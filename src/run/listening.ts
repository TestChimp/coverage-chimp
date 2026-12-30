import net from 'node:net';

/** Whether something accepts connections on this port of this machine. */
export async function listening(port: number): Promise<boolean> {
  const probe = (host: string) =>
    new Promise<boolean>((resolve) => {
      const socket = net.connect({ port, host, timeout: 1000 });
      const done = (answer: boolean) => {
        socket.destroy();
        resolve(answer);
      };
      socket.on('connect', () => done(true));
      socket.on('error', () => done(false));
      socket.on('timeout', () => done(false));
    });
  return (await Promise.all([probe('127.0.0.1'), probe('::1')])).includes(true);
}
