Without backpressure, buffered chunks pile up until the process runs out of memory. The `write()` method returns `false` when the internal buffer is full.

-   Readable streams pause when the destination is full.
-   Writable streams emit `drain` when they can accept more.

## A minimal example