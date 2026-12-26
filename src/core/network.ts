// A LAN SSH host can be reachable even when the OS reports no Internet.
type State = { type?: string; isConnected?: boolean };

export function watchNetwork(
  listen: (onState: (state: State) => void) => { remove(): void },
  initial: () => Promise<State>,
  restored: () => void,
  delay = 400,
) {
  let previous: string | undefined;
  let pending: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  function update({ type, isConnected }: State) {
    if (closed || !type || type === 'UNKNOWN') return;
    const next = isConnected === false ? 'NONE' : type;
    const last = previous;
    if (next === last) return;
    previous = next;
    clearTimeout(pending);
    if (last && next !== 'NONE') pending = setTimeout(restored, delay);
  }
  const subscription = listen(update);
  void initial()
    .then((state) => {
      if (!previous) update(state);
    })
    .catch(() => {});
  return () => {
    closed = true;
    clearTimeout(pending);
    subscription.remove();
  };
}
