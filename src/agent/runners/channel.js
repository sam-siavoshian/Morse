// A tiny async event channel: producers push, one consumer iterates with
// `for await`. Used to turn a runner's callbacks (and the bridge's emits) into
// the single async event stream runAgent returns.

export function createChannel() {
  const queue = [];
  const waiters = [];
  let closed = false;

  const push = (value) => {
    if (closed) return;
    if (waiters.length) waiters.shift().resolve({ value, done: false });
    else queue.push(value);
  };
  const close = () => {
    if (closed) return;
    closed = true;
    while (waiters.length) waiters.shift().resolve({ value: undefined, done: true });
  };

  const iterator = {
    next() {
      if (queue.length) return Promise.resolve({ value: queue.shift(), done: false });
      if (closed) return Promise.resolve({ value: undefined, done: true });
      return new Promise((resolve) => waiters.push({ resolve }));
    },
    return() { close(); return Promise.resolve({ value: undefined, done: true }); },
    [Symbol.asyncIterator]() { return this; },
  };

  return { push, close, iterator, get closed() { return closed; } };
}
