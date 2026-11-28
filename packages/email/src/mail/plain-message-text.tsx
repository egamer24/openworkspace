import { tokenize } from "linkifyjs";
import { memo } from "react";

export const PlainMessageText = memo(function PlainMessageText({
  text,
}: {
  text: string;
}) {
  if (!/https?:\/\//iu.test(text)) return text;

  return tokenize(text).map((token) => {
    const value = token.toString();

    if (!token.isLink || !/^https?:\/\//iu.test(value)) return value;

    return (
      <a
        key={token.startIndex()}
        className="text-primary underline"
        href={value}
        target="_blank"
        rel="noopener noreferrer"
      >
        {value}
      </a>
    );
  });
});
