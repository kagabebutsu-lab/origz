import { TextAttributes } from "@opentui/core";

const T = {
  text: "#e6e9f0", muted: "#8b93a7", accent: "#7dd3fc", green: "#4ade80",
  codeBg: "#0d1117", codeFg: "#a5d6ff", yellow: "#facc15", violet: "#c4b5fd",
};

/** Render chat text with ``` code fences, `inline code`, **bold**, # headings, - lists. */
export function Markdown({ text }: { text: string }) {
  const blocks: React.ReactNode[] = [];
  const parts = text.split(/```(\w*)\n?([\s\S]*?)```/g);
  // split with capture groups: [text, lang, code, text, lang, code, ...]
  for (let i = 0; i < parts.length; i++) {
    if (i % 3 === 0) {
      if (parts[i]?.trim()) blocks.push(<Prose key={i} text={parts[i]} />);
    } else if (i % 3 === 1) {
      const lang = parts[i];
      const code = parts[i + 1] ?? "";
      blocks.push(
        <box key={i} flexDirection="column" flexShrink={0} width="100%" backgroundColor={T.codeBg}
             border borderColor="#232a3a" paddingX={1} marginY={1}>
          {lang ? <text fg={T.muted}>{lang}</text> : null}
          {code.replace(/\n$/, "").split("\n").map((line, j) => (
            <text key={j} fg={T.codeFg} wrapMode="none">{line || " "}</text>
          ))}
        </box>,
      );
      i++; // skip code part
    }
  }
  return <box flexDirection="column" flexShrink={0} width="100%">{blocks}</box>;
}

function Prose({ text }: { text: string }) {
  return (
    <box flexDirection="column" flexShrink={0} width="100%">
      {text.split("\n").map((line, i) => {
        if (/^#{1,3}\s/.test(line))
          return <text key={i} fg={T.accent} attributes={TextAttributes.BOLD} wrapMode="word">
            {line.replace(/^#{1,3}\s/, "")}</text>;
        if (/^\s*[-*]\s/.test(line))
          return <text key={i} fg={T.text} wrapMode="word">{"  • "}<Inline text={line.replace(/^\s*[-*]\s/, "")} /></text>;
        if (/^\s*\d+\.\s/.test(line))
          return <text key={i} fg={T.text} wrapMode="word">{"  "}<Inline text={line.trim()} /></text>;
        if (/^>\s/.test(line))
          return <text key={i} fg={T.muted} wrapMode="word">{"│ "}<Inline text={line.slice(2)} /></text>;
        return <text key={i} fg={T.text} wrapMode="word"><Inline text={line || " "} /></text>;
      })}
    </box>
  );
}

function Inline({ text }: { text: string }) {
  const spans: React.ReactNode[] = [];
  const re = /(\[[^\]]+\]\(https?:\/\/[^)]+\)|https?:\/\/[^\s)]+|`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*)/g;
  let last = 0, m: RegExpExecArray | null, k = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) spans.push(<span key={k++}>{text.slice(last, m.index)}</span>);
    const tok = m[0];
    const link = tok.match(/^\[([^\]]+)\]\((https?:\/\/[^)]+)\)$/);
    if (link)
      spans.push(<span key={k++} fg="#7dd3fc">{`\x1b]8;;${link[2]}\x07${link[1]}\x1b]8;;\x07`}</span>);
    else if (/^https?:\/\//.test(tok))
      spans.push(<span key={k++} fg="#7dd3fc">{`\x1b]8;;${tok}\x07${tok}\x1b]8;;\x07`}</span>);
    else if (tok.startsWith("`"))
      spans.push(<span key={k++} fg={T.green} bg={T.codeBg}>{tok.slice(1, -1)}</span>);
    else if (tok.startsWith("**"))
      spans.push(<span key={k++} fg={T.yellow}><b>{tok.slice(2, -2)}</b></span>);
    else
      spans.push(<span key={k++} fg={T.violet}><i>{tok.slice(1, -1)}</i></span>);
    last = m.index + tok.length;
  }
  if (last < text.length) spans.push(<span key={k++}>{text.slice(last)}</span>);
  return <>{spans}</>;
}
