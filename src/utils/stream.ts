async function* readLines<T>(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  decoder: TextDecoder,
  parse: (line: string) => T
): AsyncGenerator<T> {
  let buffer = "";
  let done = false;
  try {
    while (true) {
      const chunk = await reader.read();
      done = chunk.done;
      if (done) break;

      buffer += decoder.decode(chunk.value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        if (line.trim()) yield parse(line);
      }
    }

    if (buffer.trim()) yield parse(buffer);
  } finally {
    if (!done) {
      try {
        await reader.cancel();
      } catch {
        // Preserve the original read or consumer error.
      }
    }
  }
}

/** Read parsed JSON Lines. */
export async function* readJsonlStream<T>(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  decoder: TextDecoder
): AsyncGenerator<T> {
  yield* readLines(reader, decoder, (line) => JSON.parse(line));
}

/** Read a list with one value per line. */
export async function* readListStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  decoder: TextDecoder
): AsyncGenerator<string> {
  yield* readLines(reader, decoder, (line) => line);
}
