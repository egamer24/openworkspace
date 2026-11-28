/** XML text helpers; parsing is in xml.ts. */
import { isValidXmlCharacters } from "../../shared/sso-fields";

export function escapeXml(value: string) {
  if (!isValidXmlCharacters(value)) {
    throw new TypeError("XML value contains invalid characters");
  }

  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}
