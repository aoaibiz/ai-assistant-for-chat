// 命令 allow: 許可リストを見る・足す・外す(spec/cli.md の allow)。ID の全部を出してよい(持ち主の手元の道具)。
import { openAccess, isValidId } from '../parts/access.mjs';

const HELP_NEXT = 'node host/bin/aafc.mjs allow --help';
const KINDS = ['user', 'group', 'room'];

function usage(cmd, detail) {
  cmd.fail('usage_invalid', detail, { next: HELP_NEXT });
}

export function register(program) {
  program.command({
    name: 'allow',
    summary: '許可リストを見る・足す・外す',
    usage: 'allow list | allow add <user|group|room> <ID> | allow remove <user|group|room> <ID> [--json]',
    actions: ['list', 'add', 'remove'],
    options: {},
    positionals: { min: 0, max: 2 },
    async run(cmd) {
      const count = cmd.positionals.length;
      if (cmd.action === 'list') {
        if (count !== 0) usage(cmd, 'positional count');
        const access = await openAccess(cmd);
        const acc = await access.list();
        const lines = [`持ち主: ${acc.owner === null ? '未登録' : '登録済み'}`];
        for (const [kind, key] of [['user', 'users'], ['group', 'groups'], ['room', 'rooms']]) {
          for (const id of acc[key]) lines.push(`${kind} ${id}`);
        }
        for (const c of acc.candidates) lines.push(`候補 ${c.kind} ${c.id} ${c.at} ${c.reason}`);
        return {
          data: {
            rev: acc.rev,
            owner: acc.owner,
            users: acc.users,
            groups: acc.groups,
            rooms: acc.rooms,
            candidates: acc.candidates.map((c) => ({ kind: c.kind, id: c.id, at: c.at, reason: c.reason })),
          },
          lines,
        };
      }

      if (count !== 2) usage(cmd, 'positional count');
      const [kind, id] = cmd.positionals;
      if (!KINDS.includes(kind)) usage(cmd, 'kind');
      if (!isValidId(kind, id)) usage(cmd, 'id_shape');
      const access = await openAccess(cmd);
      const result = cmd.action === 'add' ? await access.add(kind, id) : await access.remove(kind, id);
      const word = !result.changed ? '変わりません' : cmd.action === 'add' ? '足しました' : '外しました';
      return {
        data: { changed: result.changed, rev: result.rev, kind, id },
        lines: [`${word}: ${kind} ${id}`],
      };
    },
  });
}
