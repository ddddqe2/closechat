/* The browser keeps this owner alive while any connected tab remains open. */
import { createSessionOwner, type OwnerRequest, type OwnerEvent } from './session-owner.ts';

const owner = createSessionOwner();
const scope = globalThis as unknown as { onconnect: (event: MessageEvent) => void };
scope.onconnect = event => {
  const port = event.ports[0];
  if (!port) return;
  const send = (message: OwnerEvent) => port.postMessage(message);
  owner.add(send);
  port.onmessage = ({ data }: MessageEvent<OwnerRequest>) => owner.receive(data, send);
  port.addEventListener('close', () => owner.remove(send), { once: true });
};
