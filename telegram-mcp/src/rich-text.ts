// Plain text from Telegram's "rich messages" (message.richMessage, API layer 22x).
//
// Such messages have an EMPTY message.message: the content is a list of Instant-View-style page blocks
// (paragraphs, headings, lists, quotes, tables) made of RichText nodes. We flatten them into readable
// plain text with light markdown-like markers (lists, quotes). Media blocks become "[photo]" etc. plus
// their caption; nothing is downloaded.
//
// Telegram keeps adding block and text types. Anything unknown is not dropped: all plain text found
// inside it is collected, so a new type degrades to "text without formatting", never to "empty".

type AnyObj = Record<string, any>;

const kind = (o: unknown): string => (o && typeof o === 'object' && typeof (o as AnyObj)._ === 'string' ? (o as AnyObj)._ : '');

/** Every textPlain / string-ish leaf inside an unknown node, in order. */
function collectText(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const n of node) collectText(n, out);
  } else if (node && typeof node === 'object') {
    const o = node as AnyObj;
    if (o._ === 'textPlain' && typeof o.text === 'string') out.push(o.text);
    else if (o._ === 'textMath' || o._ === 'pageBlockMath') out.push(String(o.source ?? ''));
    else if (o._ === 'textCustomEmoji') out.push(String(o.alt ?? ''));
    else for (const [k, v] of Object.entries(o)) if (k !== '_' && typeof v === 'object') collectText(v, out);
  }
  return out;
}

/** RichText -> string. */
export function richText(t: unknown): string {
  const o = t as AnyObj;
  switch (kind(t)) {
    case '':
    case 'textEmpty':
    case 'textImage':
      return '';
    case 'textPlain':
      return String(o.text ?? '');
    case 'textConcat':
      return ((o.texts ?? []) as unknown[]).map(richText).join('');
    case 'textUrl': {
      const label = richText(o.text);
      const url = typeof o.url === 'string' ? o.url : '';
      return url && url !== label ? `${label} (${url})` : label || url;
    }
    case 'textMath':
      return String(o.source ?? '');
    case 'textCustomEmoji':
      return String(o.alt ?? '');
    case 'textDiff':
      return richText(o.text); // the current text, not the old one
    default:
      // bold, italic, underline, strike, fixed, email, phone, mention, hashtag, date, spoiler, button, ...
      return o && 'text' in o ? richText(o.text) : collectText(t).join('');
  }
}

const caption = (c: unknown): string => {
  const o = c as AnyObj;
  if (!o) return '';
  if (kind(c) === 'pageCaption') return [richText(o.text), richText(o.credit)].filter(Boolean).join(' — ');
  return richText(c);
};

const indentLines = (s: string, prefix: string) =>
  s
    .split('\n')
    .map((l) => prefix + l)
    .join('\n');

const checkbox = (item: AnyObj) => (item.checkbox ? (item.checked ? '[x] ' : '[ ] ') : '');

const media = (label: string, c: unknown) => {
  const cap = caption(c);
  return cap ? `[${label}] ${cap}` : `[${label}]`;
};

/** One PageBlock -> text (may be multi-line). Empty string = nothing to show. */
export function pageBlock(b: unknown): string {
  const o = b as AnyObj;
  switch (kind(b)) {
    case 'pageBlockTitle':
    case 'pageBlockSubtitle':
    case 'pageBlockHeader':
    case 'pageBlockSubheader':
    case 'pageBlockHeading1':
    case 'pageBlockHeading2':
    case 'pageBlockHeading3':
    case 'pageBlockHeading4':
    case 'pageBlockHeading5':
    case 'pageBlockHeading6':
    case 'pageBlockKicker':
    case 'pageBlockParagraph':
    case 'pageBlockFooter':
    case 'pageBlockThinking':
    case 'pageBlockPreformatted':
      return richText(o.text);
    case 'pageBlockAuthorDate':
      return richText(o.author);
    case 'pageBlockMath':
      return String(o.source ?? '');
    case 'pageBlockDivider':
      return '———';
    case 'pageBlockAnchor':
    case 'pageBlockUnsupported':
    case 'pageBlockButtonRow':
      return '';
    case 'pageBlockList':
      return ((o.items ?? []) as AnyObj[])
        .map((it) => {
          const body = kind(it) === 'pageListItemBlocks' ? blocks(it.blocks, '\n') : richText(it.text);
          return indentLines(body, '   ').replace(/^ {3}/, `• ${checkbox(it)}`);
        })
        .join('\n');
    case 'pageBlockOrderedList':
      return ((o.items ?? []) as AnyObj[])
        .map((it, i) => {
          const num = it.num || String((o.start ?? 1) + i);
          const body = kind(it) === 'pageListOrderedItemBlocks' ? blocks(it.blocks, '\n') : richText(it.text);
          const head = `${num}${/[.)]$/.test(num) ? '' : '.'} ${checkbox(it)}`;
          return indentLines(body, ' '.repeat(head.length)).replace(/^ +/, head);
        })
        .join('\n');
    case 'pageBlockBlockquote':
    case 'pageBlockPullquote': {
      const quote = indentLines(richText(o.text), '> ');
      const cap = richText(o.caption);
      return cap ? `${quote}\n— ${cap}` : quote;
    }
    case 'pageBlockBlockquoteBlocks': {
      const quote = indentLines(blocks(o.blocks, '\n'), '> ');
      const cap = richText(o.caption);
      return cap ? `${quote}\n— ${cap}` : quote;
    }
    case 'pageBlockDetails':
      return [richText(o.title), blocks(o.blocks, '\n')].filter(Boolean).join('\n');
    case 'pageBlockTable': {
      const rows = ((o.rows ?? []) as AnyObj[]).map((r) => ((r.cells ?? []) as AnyObj[]).map((c) => richText(c.text)).join(' | '));
      return [richText(o.title), ...rows].filter(Boolean).join('\n');
    }
    case 'pageBlockPhoto':
      return media('photo', o.caption);
    case 'pageBlockVideo':
      return media('video', o.caption);
    case 'pageBlockAudio':
      return media('audio', o.caption);
    case 'pageBlockDocument':
      return media('file', o.caption);
    case 'pageBlockMap':
      return media('map', o.caption);
    case 'pageBlockEmbed':
    case 'pageBlockEmbedPost':
      return media(`embed${o.url ? ` ${o.url}` : ''}`, o.caption);
    case 'pageBlockCollage':
    case 'pageBlockSlideshow':
      return media(`${((o.items ?? []) as unknown[]).length} media`, o.caption);
    case 'pageBlockCover':
      return pageBlock(o.cover);
    case 'pageBlockChannel':
      return `[channel ${o.channel?.title ?? ''}]`.replace(' ]', ']');
    case 'pageBlockRelatedArticles':
      return richText(o.title);
    default:
      // A block type we do not know yet: keep its text rather than lose it.
      return collectText(b).join(' ').trim();
  }
}

function blocks(list: unknown, sep: string): string {
  return ((Array.isArray(list) ? list : []) as unknown[])
    .map(pageBlock)
    .filter((s) => s.trim() !== '')
    .join(sep);
}

/** message.richMessage -> plain text. Top-level blocks are separated by a blank line. */
export function richMessageText(rm: unknown): string {
  return blocks((rm as AnyObj)?.blocks, '\n\n').trim();
}
