Opening paragraph before any heading. It describes the document in a couple of sentences so that it is a real passage.

## Install

Run the installer with the default options. The installer writes its configuration to the home directory and exits.

- first item explains the first option in some detail
- second item explains the second option
  and continues on an indented line
- third item is short

```sh
npm install example
example --init
```

| Option | Default | Meaning |
|---|---|---|
| `port` | 3000 | Listening port |
| `host` | 127.0.0.1 | Listening address |

## Usage

The usage section has one very long line of prose that must be split at sentence ends. Each sentence here is ordinary English text that talks about the tool. The tool reads files from disk and writes them back after processing. Processing includes parsing, validating and normalising the content of every file it finds. Errors are reported with the file name and the line number so that they can be fixed quickly. A summary is printed at the end with the number of files processed and the number of errors found. The exit code is zero when no error was found and one otherwise. Logs can be redirected to a file with the usual shell redirection operators. Verbose output is enabled with a flag and prints every file name as it is processed. Quiet mode suppresses everything except errors and the final summary line. The configuration file can override every default that the command line accepts. Unknown keys in the configuration file are reported as warnings and ignored. The tool never modifies files outside the directory it was started in. Symbolic links are followed only when a flag allows it, and loops are detected. Hidden files are skipped unless they are named explicitly on the command line. Large files are streamed so that memory use stays flat.

Final short note.
