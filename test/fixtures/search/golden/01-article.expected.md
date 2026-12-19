# Understanding Backpressure | Example Engineering Blog

# Understanding Backpressure

Streams let a program process data _piece by piece_ instead of loading it all into memory. When the consumer is slower than the producer, **backpressure** tells the producer to wait.

## Why it matters

Without backpressure, buffered chunks pile up until the process runs out of memory. The `write()` method returns `false` when the internal buffer is full.

-   Readable streams pause when the destination is full.
-   Writable streams emit `drain` when they can accept more.

## A minimal example

```ts
import { pipeline } from 'node:stream/promises';

await pipeline(source, transform, destination);

// pipeline() handles backpressure and errors for you.
```

### Handling drain by hand

```js
if (!writer.write(chunk)) {
  await once(writer, 'drain');
}
```

> Prefer `pipeline()` over manual `pipe()` chains.

1.  Measure the buffer size.
2.  Respect the return value of `write()`.
3.  Wait for `drain`.

That is all there is to it.