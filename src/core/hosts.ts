import type { ModelMemory, ModelPreferences } from './models';

export type AuthKind = 'password' | 'key';
export type Credential = { kind: AuthKind; value: string; passphrase?: string };
export type Pin = { hostId: string; threadId: string };
export type PinAction = 'pin' | 'unpin' | { swap: Pin };
export type Host = {
  id: string;
  label: string;
  host: string;
  port: number;
  user: string;
  auth: AuthKind;
  fingerprint?: string;
  algorithm?: string;
  cwd?: string;
  binary?: string;
  socket?: string;
  models?: ModelPreferences;
  secret?: string;
  disabled?: boolean;
  pins?: { id: string; order: number }[];
};
export type Login = Pick<Host, 'host' | 'port' | 'user' | 'fingerprint' | 'binary' | 'socket'> & {
  credential?: Credential;
  pairing?: { id: string; expires: number; seed: string };
};

export function endpoint(host: Host) {
  const name = host.host.includes(':') ? '[' + host.host + ']' : host.host;
  return host.user + '@' + name + (host.port === 22 ? '' : ':' + host.port);
}

// No arbitrary ssh options or shell snippets are accepted. A mobile device has
// its own trust store and cannot resolve aliases from the desktop's ~/.ssh/config.
export function parseEndpoint(input: string) {
  const text = input
    .trim()
    .replace(/^ssh:\/\//i, '')
    .replace(/\/$/, '');
  const match = /^([^@\s/:\\]+)@(\[[a-fA-F0-9:.%_-]+\]|[a-zA-Z0-9_.-]+)(?::(\d{1,5}))?$/.exec(text);
  if (
    !match ||
    !match[1] ||
    !match[2] ||
    match[2].startsWith('-') ||
    /[\x00-\x1f\x7f]/.test(text)
  ) {
    throw new Error('请填写 用户名@主机，可加 :端口。IPv6 地址请加方括号。');
  }
  const port = Number(match[3] ?? 22);
  if (port < 1 || port > 65535) throw new Error('端口应在 1 到 65535 之间。');
  return { user: match[1], host: match[2].replace(/^\[|\]$/g, '').toLowerCase(), port };
}

export function remotePath(value?: string) {
  const path = value?.trim();
  if (!path) return undefined;
  if (!path.startsWith('/') || /[\x00-\x1f\x7f]/.test(path) || path.length > 4096) {
    throw new Error('请填写远端绝对路径，例如 /home/dev/project。');
  }
  return path;
}

export function sameEndpoint(a: Host, b: Host) {
  return a.host === b.host && a.port === b.port && a.user === b.user;
}

export function sameService(a: Host, b: Host) {
  return (
    a.id === b.id &&
    sameEndpoint(a, b) &&
    a.fingerprint === b.fingerprint &&
    a.binary === b.binary &&
    a.socket === b.socket
  );
}

export function canUseSecret(a: Host, b: Host) {
  return (
    sameEndpoint(a, b) && !!a.fingerprint && a.fingerprint === b.fingerprint && a.auth === b.auth
  );
}

export function login(host: Host, credential?: Credential): Login {
  if (host.disabled) throw new Error('请先在设置中启用此主机。');
  const { host: address, user, port, binary, socket, fingerprint } = host;
  if (credential && (!fingerprint || credential.kind !== host.auth)) {
    throw new Error('请先确认这台主机的指纹和登录方式。');
  }
  return { host: address, user, port, binary, socket, fingerprint, credential };
}

export interface SecretStorage {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

// SecureStore can reject individual values above 2 KiB on some devices.
// Publish a new immutable set of chunks before switching the manifest.
export class Hosts {
  private readonly index = 'argus.hosts.v1';
  constructor(
    private storage: SecretStorage,
    private uuid: () => string,
  ) {}

  // A background/foreground transition can temporarily mount two sheets.
  // Serialize the index read-modify-write and keep readers out of chunk cleanup.
  private tail: Promise<void> = Promise.resolve();
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work);
    this.tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  list() {
    return this.exclusive(() => this.readList());
  }
  getCredential(host: Host) {
    return this.exclusive(() => this.readCredential(host));
  }
  save(profile: Host, remember: boolean, secret?: Credential) {
    return this.exclusive(() => this.writeProfile(profile, remember, secret));
  }
  remove(id: string) {
    return this.exclusive(() => this.removeProfile(id));
  }

  setEnabled(id: string, enabled: boolean) {
    return this.exclusive(async () => {
      const profiles = await this.readList();
      const host = profiles.find((h) => h.id === id);
      if (!host) throw new Error('连接已移除。');
      if (enabled) delete host.disabled;
      else host.disabled = true;
      await this.publish(profiles);
      return profiles;
    });
  }

  // Only IDs and the global order go in the protected index. Names and paths
  // are read from the authenticated service and never copied into a bookmark.
  updatePin(profile: Host, threadId: string, action: PinAction) {
    return this.exclusive(async () => {
      const profiles = await this.readList();
      const host = profiles.find((h) => sameService(h, profile));
      if (!host || host.disabled) throw new Error('请先连接已保存的主机。');
      const pin = host.pins?.find((item) => item.id === threadId);
      if (action === 'unpin') {
        if (!pin) return profiles;
        host.pins = host.pins!.filter((item) => item !== pin);
        if (!host.pins.length) delete host.pins;
      } else if (action === 'pin') {
        if (pin) return profiles;
        const ranks = profiles.flatMap((h) => h.pins?.map((p) => p.order) ?? []);
        (host.pins ??= []).push({ id: threadId, order: Math.max(0, ...ranks) + 1 });
      } else {
        const other = profiles.find((h) => h.id === action.swap.hostId && !h.disabled);
        const target = other?.pins?.find((item) => item.id === action.swap.threadId);
        if (!pin || !target) throw new Error('置顶列表已更新，请重试。');
        [pin.order, target.order] = [target.order, pin.order];
      }
      await this.publish(profiles);
      return profiles;
    });
  }

  // Model previews and per-thread source hints are disposable. Keep them out
  // of the credential index so a full or corrupt cache cannot block sign-in.
  getModels(host: Host): Promise<ModelMemory> {
    return this.exclusive(async () => {
      const ref = await this.storage.get('argus.models.' + host.id);
      if (!ref) return {};
      const { binding, data } = JSON.parse(await this.read(ref));
      return sameService(binding, host) ? data : {};
    });
  }
  saveModels(profile: Host, data: ModelMemory) {
    return this.exclusive(async () => {
      const current = (await this.readList()).find((h) => h.id === profile.id);
      if (!current || !sameService(current, profile)) return;
      const { id, user, host, port, fingerprint, binary, socket } = profile;
      const binding = { id, user, host, port, fingerprint, binary, socket };
      const key = 'argus.models.' + id;
      const old = await this.storage.get(key);
      let payload = JSON.stringify({ binding, data });
      if (payload.length > 140000)
        payload = JSON.stringify({ binding, data: { bindings: data.bindings } });
      const ref = await this.store(payload);
      try {
        await this.storage.set(key, ref);
      } catch (e) {
        await this.forget(ref);
        throw e;
      }
      await this.forget(old);
    });
  }
  private async forgetModels(id: string) {
    const key = 'argus.models.' + id;
    const old = await this.storage.get(key);
    if (old) {
      await this.storage.remove(key);
      await this.forget(old);
    }
  }

  private async store(data: string) {
    const key = 'argus.' + this.uuid();
    const chunks: string[] = [];
    let chunk = '';
    for (const char of data) {
      if (chunk.length >= 560) {
        chunks.push(chunk);
        chunk = '';
      }
      chunk += char;
    }
    if (chunk) chunks.push(chunk);
    if (chunks.length > 256) throw new Error('保存内容过大。');
    const ref = key + '.' + chunks.length;
    try {
      for (let i = 0; i < chunks.length; i++) await this.storage.set(key + '.' + i, chunks[i]!);
      return ref;
    } catch (error) {
      await this.forget(ref);
      throw error;
    }
  }

  private keys(ref: string) {
    const match = /^(argus\.[\w-]+)\.(\d+)$/.exec(ref);
    if (!match || !Number(match[2]) || Number(match[2]) > 256)
      throw new Error('本机凭据索引损坏。');
    return Array.from({ length: Number(match[2]) }, (_, i) => match[1] + '.' + i);
  }

  private async read(ref: string) {
    let data = '';
    for (const key of this.keys(ref)) {
      const part = await this.storage.get(key);
      if (part === null) throw new Error('本机保存的数据不完整，请重新输入。');
      data += part;
    }
    return data;
  }

  private async forget(ref?: string | null) {
    if (ref)
      await Promise.all(this.keys(ref).map((key) => this.storage.remove(key).catch(() => {})));
  }

  private async readList(): Promise<Host[]> {
    const ref = await this.storage.get(this.index);
    if (!ref) return [];
    const items = JSON.parse(await this.read(ref)) as Host[];
    if (!Array.isArray(items)) throw new Error('无法读取连接列表。');
    return items;
  }

  private async readCredential(host: Host): Promise<Credential | undefined> {
    if (!host.secret || !host.fingerprint) return;
    const saved = JSON.parse(await this.read(host.secret)) as {
      binding: Host;
      credential: Credential;
    };
    if (
      !canUseSecret(saved.binding, host) ||
      saved.binding.id !== host.id ||
      saved.credential.kind !== host.auth
    )
      return;
    return saved.credential;
  }

  private async publish(hosts: Host[]) {
    const old = await this.storage.get(this.index);
    const ref = await this.store(JSON.stringify(hosts));
    try {
      await this.storage.set(this.index, ref);
    } catch (error) {
      await this.forget(ref);
      throw error;
    }
    await this.forget(old);
  }

  private async writeProfile(profile: Host, remember: boolean, secret?: Credential) {
    const hosts = await this.readList();
    const previous = hosts.find((item) => item.id === profile.id);
    const { id, label, user, host, port, fingerprint, algorithm, auth, cwd, binary, socket } =
      profile;
    const next: Host = {
      id,
      label,
      user,
      host,
      port,
      fingerprint,
      algorithm,
      auth,
      cwd,
      binary,
      socket,
      ...(previous?.disabled ? { disabled: true } : {}),
      ...(profile.models ? { models: profile.models } : {}),
    };
    if (previous?.pins && sameService(previous, next)) next.pins = previous.pins;
    if (previous && !sameService(previous, next)) {
      // The first verified login can complete an offline profile. A move or
      // key change must never carry trusted defaults to the replacement host.
      if (
        !sameEndpoint(previous, next) ||
        previous.fingerprint ||
        previous.socket !== socket ||
        previous.binary !== binary
      )
        delete next.models;
    }
    if (remember && secret && profile.fingerprint && secret.kind === profile.auth) {
      next.secret = await this.store(
        JSON.stringify({
          binding: { id, user, host, port, fingerprint, auth },
          credential: secret,
        }),
      );
    } else if (remember && previous && canUseSecret(previous, next)) {
      next.secret = previous.secret;
    }
    const updated = previous
      ? hosts.map((item) => (item.id === next.id ? next : item))
      : [...hosts, next];
    try {
      await this.publish(updated);
    } catch (error) {
      if (next.secret !== previous?.secret) await this.forget(next.secret);
      throw error;
    }
    if (previous?.secret !== next.secret) await this.forget(previous?.secret);
    if (previous && !sameService(previous, next)) await this.forgetModels(id).catch(() => {});
    return updated;
  }

  private async removeProfile(id: string) {
    const hosts = await this.readList();
    const remaining = hosts.filter((item) => item.id !== id);
    await this.publish(remaining);
    await this.forget(hosts.find((item) => item.id === id)?.secret);
    await this.forgetModels(id).catch(() => {});
    return remaining;
  }
}
