import { login, parseEndpoint, type Host, type Hosts, type Login } from './hosts';
import { ConnectionError, type Dial } from './transport';

export type Ticket = { host: Host; pairing: NonNullable<Login['pairing']> };

export function parseTicket(text: string, known: Host[], id: string, now = Date.now()): Ticket {
  const invalid = new ConnectionError('pairInvalid');
  if (text.length > 1024) throw invalid;
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw invalid;
  }
  if (
    !data ||
    data.v !== 'argus-ssh-1' ||
    typeof data.h !== 'string' ||
    !/^[a-zA-Z0-9_.:][a-zA-Z0-9_.:-]{0,252}$/.test(data.h) ||
    !Number.isInteger(data.p) ||
    data.p < 1 ||
    data.p > 65535 ||
    typeof data.u !== 'string' ||
    !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/.test(data.u) ||
    typeof data.f !== 'string' ||
    !/^SHA256:[a-zA-Z0-9+/]{43}$/.test(data.f) ||
    typeof data.id !== 'string' ||
    !/^[a-f0-9]{32}$/.test(data.id) ||
    typeof data.k !== 'string' ||
    !/^[a-zA-Z0-9+/]{43}=$/.test(data.k) ||
    !Number.isSafeInteger(data.t)
  )
    throw invalid;
  if (data.t * 1000 <= now || data.t * 1000 > now + 130000)
    throw new ConnectionError('pairExpired');
  const target = parseEndpoint(
    data.u + '@' + (data.h.includes(':') ? '[' + data.h + ']' : data.h) + ':' + data.p,
  );
  for (const entry of known) {
    if (
      entry.host.toLowerCase() === target.host &&
      entry.port === target.port &&
      entry.fingerprint &&
      entry.fingerprint !== data.f
    )
      throw new ConnectionError('hostKeyChanged');
  }
  return {
    host: {
      ...target,
      id,
      label: target.host,
      auth: 'key',
      algorithm: 'ssh-ed25519',
      fingerprint: data.f,
    },
    pairing: { id: data.id, expires: data.t, seed: data.k },
  };
}

// The temporary seed never enters a Host or the vault. Once the final ACK
// leaves the phone we retain its device key even if the response is lost.
export async function pairDevice(
  ticket: Ticket,
  dial: Dial,
  hosts: Hosts,
  signal: AbortSignal,
  phase: (step: 'confirm' | 'saving', code?: string) => void,
) {
  const { host, pairing } = ticket;
  if (signal.aborted) throw new ConnectionError('cancelled');
  if (Date.now() >= pairing.expires * 1000) throw new ConnectionError('pairExpired');
  const wire = dial({ ...login(host), pairing });
  const stop = () => wire.close();
  signal.addEventListener('abort', stop);
  const timer = setTimeout(stop, Math.max(1, pairing.expires * 1000 - Date.now()));
  let confirmed = false,
    committing = false;
  let saved: Host | undefined;
  try {
    while (!signal.aborted) {
      const batch = await wire.read();
      if (!batch || signal.aborted) break;
      for (const event of batch) {
        if (event.kind === 'failure') throw new ConnectionError(event.code);
        if (event.kind === 'pairCode' && !confirmed) {
          if (!/^[A-F0-9]{4}(-[A-F0-9]{4}){2}$/.test(event.code))
            throw new ConnectionError('pairInvalid');
          confirmed = true;
          phase('confirm', event.code);
        } else if (event.kind === 'pairKey' && confirmed && !saved) {
          if (
            !event.value.startsWith('-----BEGIN OPENSSH PRIVATE KEY-----') ||
            event.value.length > 1024
          )
            throw new ConnectionError('pairInvalid');
          phase('saving');
          try {
            const list = await hosts.save(host, true, { kind: 'key', value: event.value });
            saved = list.find((item) => item.id === host.id);
            if (!saved || (await hosts.getCredential(saved))?.value !== event.value)
              throw new Error();
          } catch {
            throw new ConnectionError('pairStorage');
          }
          if (
            signal.aborted ||
            Date.now() >= pairing.expires * 1000 ||
            !wire.push({ kind: 'pairSaved' })
          )
            throw new ConnectionError('pairClosed');
          committing = true;
        } else if (event.kind === 'paired' && committing && saved) {
          return saved;
        } else throw new ConnectionError('pairInvalid');
      }
    }
    throw new ConnectionError(Date.now() >= pairing.expires * 1000 ? 'pairExpired' : 'pairClosed');
  } catch (err) {
    if (committing) throw new ConnectionError('pairUnknown');
    if (saved) await hosts.remove(saved.id);
    throw err;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
    wire.close();
  }
}
