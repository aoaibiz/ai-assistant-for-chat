// メンションの判定(spec/access-control.md §3)。グループの発話で、呼ばれたかだけを返す。置き場を読まない。

// 呼び名の比べ方: 両方を NFKC に直し、英字の大小を区別しない。
function fold(text) {
  return String(text).normalize('NFKC').toLowerCase();
}

export function createMention(ctx) {
  void ctx;

  // 上から順に見る。1) isSelf が true の相手 2) isSelf の欄が 1 つも無い形で、相手の ID が bot の ID 3) 呼び名が本文に在る。
  // 全員あて(type が all)だけでは、呼ばれていない。
  function isAddressed(message, botUserId, callNames) {
    const listed = message?.mention?.mentionees;
    const mentionees = Array.isArray(listed) ? listed.filter((m) => m !== null && typeof m === 'object') : [];

    if (mentionees.some((m) => m.isSelf === true)) return true;

    const hasIsSelfField = mentionees.some((m) => Object.hasOwn(m, 'isSelf'));
    if (!hasIsSelfField && typeof botUserId === 'string' && botUserId !== '') {
      if (mentionees.some((m) => m.type === 'user' && m.userId === botUserId)) return true;
    }

    const text = typeof message?.text === 'string' ? message.text : '';
    if (text !== '' && Array.isArray(callNames)) {
      const body = fold(text);
      for (const name of callNames) {
        if (typeof name !== 'string') continue;
        const key = fold(name).trim();
        if (key !== '' && body.includes(key)) return true;
      }
    }
    return false;
  }

  return Object.freeze({ isAddressed });
}
