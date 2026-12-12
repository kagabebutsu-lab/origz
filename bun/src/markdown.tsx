import { TextAttributes } from "@opentui/core";

const DARK = {
  text: "#e6e9f0", muted: "#8b93a7", accent: "#7dd3fc", green: "#4ade80",
  codeBg: "#0d1117", codeFg: "#a5d6ff", yellow: "#facc15", violet: "#c4b5fd",
  border: "#232a3a",
};
const LIGHT = {
  text: "#1f2430", muted: "#5b6474", accent: "#0369a1", green: "#15803d",
  codeBg: "#eef1f6", codeFg: "#0b3d66", yellow: "#a16207", violet: "#6d28d9",
  border: "#cbd5e1",
};
type Palette = typeof DARK;

/** Markdown: code fences, tables, headings, lists, checkboxes, quotes, inline. */
export function Markdown({ text, light = false }: { text: string; light?: boolean }) {
  const T = light ? LIGHT : DARK;
  const blocks: React.ReactNode[] = [];
  const parts = text.split(/```(\w*)\n?([\s\S]*?)```/g);
  for (let i = 0; i < parts.length; i++) {
    if (i % 3 === 0) {
      if (parts[i]?.trim()) blocks.push(<Prose key={i} text={parts[i]} T={T} />);
    } else if (i % 3 === 1) {
      const lang = parts[i];
      const code = parts[i + 1] ?? "";
      blocks.push(
        <box key={i} flexDirection="column" flexShrink={0} width="100%" backgroundColor={T.codeBg}
             border borderColor={T.border} paddingX={1} marginY={1}>
          {lang ? <text fg={T.muted}>{lang}</text> : null}
          {code.replace(/\n$/, "").split("\n").map((line, j) => (
            <text key={j} fg={T.codeFg} wrapMode="word">{line || " "}</text>
          ))}
        </box>,
      );
      i++;
    }
  }
  return <box flexDirection="column" flexShrink={0} width="100%">{blocks}</box>;
}

function isTableRow(line: string) {
  return /^\s*\|.*\|\s*$/.test(line);
}
function isTableDivider(line: string) {
  return /^\s*\|?[\s:|-]+\|?\s*$/.test(line) && line.includes("-");
}
function tableCells(line: string): string[] {
  return line.trim().replace(/^\||\|$/g, "").split("|").map(c => c.trim());
}

function Prose({ text, T }: { text: string; T: Palette }) {
  const lines = text.split("\n");
  const out: React.ReactNode[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // Markdown table: header row + divider + body rows.
    if (isTableRow(line) && i + 1 < lines.length && isTableDivider(lines[i + 1])) {
      const rows = [tableCells(line)];
      i += 2;
      while (i < lines.length && isTableRow(lines[i])) rows.push(tableCells(lines[i++]));
      i--;
      const widths = rows[0].map((_, col) =>
        Math.min(28, Math.max(...rows.map(r => (r[col] ?? "").length))));
      out.push(
        <box key={`t${i}`} flexDirection="column" flexShrink={0} width="100%" marginY={1}>
          {rows.map((row, r) => (
            <text key={r} fg={r === 0 ? T.accent : T.text}
                  attributes={r === 0 ? TextAttributes.BOLD : undefined} wrapMode="word">
              {row.map((cell, col) => cell.padEnd(widths[col])).join(" │ ")}
            </text>
          ))}
        </box>,
      );
      continue;
    }
    if (/^#{1,6}\s/.test(line)) {
      out.push(<text key={i} fg={T.accent} attributes={TextAttributes.BOLD} wrapMode="word">
        {line.replace(/^#{1,6}\s/, "")}</text>);
      continue;
    }
    const checkbox = line.match(/^(\s*)[-*]\s+\[( |x|X)\]\s+(.*)$/);
    if (checkbox) {
      const indent = " ".repeat(Math.min(8, checkbox[1].length));
      out.push(<text key={i} fg={T.text} wrapMode="word">
        {`${indent}${checkbox[2].toLowerCase() === "x" ? "☑" : "☐"} `}
        <Inline text={checkbox[3]} T={T} /></text>);
      continue;
    }
    const bullet = line.match(/^(\s*)[-*]\s+(.*)$/);
    if (bullet) {
      const indent = " ".repeat(Math.min(8, bullet[1].length));
      out.push(<text key={i} fg={T.text} wrapMode="word">
        {`${indent}• `}<Inline text={bullet[2]} T={T} /></text>);
      continue;
    }
    if (/^\s*\d+\.\s/.test(line)) {
      out.push(<text key={i} fg={T.text} wrapMode="word">{"  "}<Inline text={line.trim()} T={T} /></text>);
      continue;
    }
    if (/^>\s?/.test(line)) {
      out.push(<text key={i} fg={T.muted} wrapMode="word">{"│ "}<Inline text={line.replace(/^>\s?/, "")} T={T} /></text>);
      continue;
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      out.push(<text key={i} fg={T.muted}>{"─".repeat(24)}</text>);
      continue;
    }
    out.push(<text key={i} fg={T.text} wrapMode="word"><Inline text={line || " "} T={T} /></text>);
  }
  return <box flexDirection="column" flexShrink={0} width="100%">{out}</box>;
}

function Inline({ text, T }: { text: string; T: Palette }) {
  const spans: React.ReactNode[] = [];
  const re = /(\[[^\]]+\]\(https?:\/\/[^)]+\)|https?:\/\/[^\s)]+|`[^`]+`|\*\*[^*]+\*\*|~~[^~]+~~|\*[^*]+\*)/g;
  let last = 0, m: RegExpExecArray | null, k = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) spans.push(<span key={k++}>{text.slice(last, m.index)}</span>);
    const tok = m[0];
    const link = tok.match(/^\[([^\]]+)\]\((https?:\/\/[^)]+)\)$/);
    if (link)
      spans.push(<span key={k++} fg={T.accent}><u>{link[1]}</u>{link[1] === link[2] ? "" : ` (${link[2]})`}</span>);
    else if (/^https?:\/\//.test(tok))
      spans.push(<span key={k++} fg={T.accent}><u>{tok}</u></span>);
    else if (tok.startsWith("`"))
      spans.push(<span key={k++} fg={T.green} bg={T.codeBg}>{tok.slice(1, -1)}</span>);
    else if (tok.startsWith("**"))
      spans.push(<span key={k++} fg={T.yellow}><b>{tok.slice(2, -2)}</b></span>);
    else if (tok.startsWith("~~"))
      spans.push(<span key={k++} fg={T.muted}><s>{tok.slice(2, -2)}</s></span>);
    else
      spans.push(<span key={k++} fg={T.violet}><i>{tok.slice(1, -1)}</i></span>);
    last = m.index + tok.length;
  }
  if (last < text.length) spans.push(<span key={k++}>{text.slice(last)}</span>);
  return <>{spans}</>;
}
