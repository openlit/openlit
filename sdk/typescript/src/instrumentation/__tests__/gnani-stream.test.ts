import { observeStream } from '../gnani/speech';

test('reports source abort to a consumer that never reads', async () => {
  let abort!: (error: Error) => void;
  const source = new ReadableStream({ start(controller) { abort = e => controller.error(e); } });
  const finish = jest.fn();
  const reader = observeStream(source, jest.fn(), finish).getReader();
  const error = new Error('connection lost');
  abort(error);
  await expect(reader.closed).rejects.toBe(error);
  expect(finish).toHaveBeenCalledTimes(1);
});

test('delivers the last chunk and finalizes only once', async () => {
  const finish = jest.fn();
  const reader = observeStream(new ReadableStream({
    pull(controller) { controller.enqueue(1); controller.close(); }
  }), jest.fn(), finish).getReader();
  await expect(reader.read()).resolves.toEqual({ done: false, value: 1 });
  await expect(reader.read()).resolves.toEqual({ done: true, value: undefined });
  expect(finish).toHaveBeenCalledTimes(1);
  expect(finish).toHaveBeenCalledWith(undefined, true);
});
