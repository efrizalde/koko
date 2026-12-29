// Query replies the terminal emulator generates while parsing output, as
// opposed to keys the person typed. Replayed scrollback can hold queries a
// program asked long ago; answering them types stale bytes into whatever is
// running now, so the terminal screen drops reply-shaped input that the
// bridge marks as coming from a replay. Live replies still go through, and
// anything that is not exactly one or more replies is treated as typing.
const REPLY =
  /^(?:\x1b\[[?>=]?[0-9;]*c|\x1b\[\??[0-9;]*R|\x1b\[\??[0-9;]*n|\x1b\[\?[0-9;]*u|\x1b\[\?[0-9;]*\$y|\x1b\[[0-9;]*t|\x1b\[>[0-9;]*m|\x1bP[01]\$r[^\x1b]*\x1b\\|\x1bP>\|[^\x1b]*\x1b\\|\x1b\](?:4;[0-9]+|1[0-9]|52;[a-zA-Z]*);[^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\][Ll][^\x07\x1b]*(?:\x07|\x1b\\))/;

export function isTerminalQueryReply(data: string) {
  let rest = data;
  while (rest) {
    const match = REPLY.exec(rest);
    if (!match) return false;
    rest = rest.slice(match[0].length);
  }
  return data.length > 0;
}
