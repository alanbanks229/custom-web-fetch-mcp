# Configuration reference

Widget reads its settings from environment variables at startup.

## Variables

| Name | Default | Description |
| --- | --- | --- |
| `WIDGET_PORT` | 8080 | TCP port to listen on. |
| `WIDGET_HOST` | 127.0.0.1 | Address to bind. Use `0.0.0.0` for all interfaces. |
| `WIDGET_LOG` | info | One of _debug_, _info_, _warn_. |

## Example

```sh
WIDGET_PORT=9000 widget serve
```