import { getDomainWithoutSuffix } from "tldts";

import { confusablesData } from "./confusables-data";
import { organizationalDomain } from "./org-domain";

// --- Punycode (RFC 3492 decoding only) ------------------------------------

const BASE = 36;
const T_MIN = 1;
const T_MAX = 26;
const SKEW = 38;
const DAMP = 700;

function adapt(delta: number, points: number, first: boolean) {
  let value = first ? Math.floor(delta / DAMP) : delta >> 1;
  value += Math.floor(value / points);
  let k = 0;

  while (value > ((BASE - T_MIN) * T_MAX) >> 1) {
    value = Math.floor(value / (BASE - T_MIN));
    k += BASE;
  }

  return k + Math.floor(((BASE - T_MIN + 1) * value) / (value + SKEW));
}

function digit(code: number) {
  if (code >= 48 && code <= 57) return code - 22;

  if (code >= 65 && code <= 90) return code - 65;

  if (code >= 97 && code <= 122) return code - 97;

  return BASE;
}

export function decodePunycodeLabel(input: string) {
  const delimiter = input.lastIndexOf("-");
  const basic = delimiter > 0 ? input.slice(0, delimiter) : "";

  // RFC 3492 §6.2: the part before the delimiter holds basic (ASCII) code points only.
  const output = Array.from(basic, (char) => char.charCodeAt(0));

  if (output.some((code) => code >= 0x80)) return null;

  let n = 128;
  let i = 0;
  let bias = 72;

  for (let index = delimiter > 0 ? delimiter + 1 : 0; index < input.length;) {
    const oldI = i;

    for (let w = 1, k = BASE; ; k += BASE) {
      if (index >= input.length) return null;
      const value = digit(input.charCodeAt(index++));

      if (value >= BASE) return null;
      i += value * w;
      const t = k <= bias ? T_MIN : k >= bias + T_MAX ? T_MAX : k - bias;

      if (value < t) break;
      w *= BASE - t;
    }

    bias = adapt(i - oldI, output.length + 1, oldI === 0);
    n += Math.floor(i / (output.length + 1));
    i %= output.length + 1;

    if (n > 0x10_ff_ff) return null;
    output.splice(i++, 0, n);
  }

  return String.fromCodePoint(...output);
}

/** `xn--` labels decoded to Unicode; other labels unchanged. */
export function domainToUnicode(domain: string) {
  return domain
    .split(".")
    .map((label) =>
      label.toLocaleLowerCase().startsWith("xn--")
        ? (decodePunycodeLabel(label.slice(4)) ?? label)
        : label
    )
    .join(".");
}

// --- UTS #39 confusable skeleton ---------------------------------------------

const CONFUSABLES = new Map<string, string>();

{
  let point = 0;

  for (const entry of confusablesData.split(",")) {
    const [delta, to] = entry.split(":");

    point += Number.parseInt(delta, 36);
    CONFUSABLES.set(
      String.fromCodePoint(point),
      String.fromCodePoint(
        ...to.split(".").map((code) => Number.parseInt(code, 36))
      )
    );
  }
}

/**
 * UTS #39 `skeleton(X) = NFD(map each character of NFD(X) via
 * confusables.txt)`: two strings that look alike have the same skeleton.
 * Case is kept: a capital Greek Nu is drawn like an N, its lowercase like a v.
 */
export function skeleton(value: string) {
  return Array.from(
    value.normalize("NFD"),
    (char) => CONFUSABLES.get(char) ?? char
  )
    .join("")
    .normalize("NFD");
}

/**
 * The skeletons of a text written in lowercase and in capitals. The
 * confusables data is case-sensitive, so a look-alike may show in one case
 * only: a capital Greek Nu in "Νikοs" is an N, its lowercase a v; "1BM"
 * reads as "IBM", "1bm" not as "ibm". Folding before the skeleton would
 * miss the first; folding after it would merge "Ian" (I→l) with "Lan".
 * Mail shows a name as written and a domain in either case, so two texts
 * that share either skeleton look alike.
 */
function caseSkeletons(value: string) {
  return [
    skeleton(value.toLocaleLowerCase()),
    skeleton(value.toLocaleUpperCase()),
  ] as const;
}

export function levenshtein(left: string, right: string) {
  if (left === right) return 0;
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);

  for (let i = 1; i <= left.length; i += 1) {
    const current = [i];

    for (let j = 1; j <= right.length; j += 1) {
      current[j] = Math.min(
        current[j - 1] + 1,
        previous[j] + 1,
        previous[j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1)
      );
    }

    previous = current;
  }

  return previous[right.length];
}

/** Registrable label without the public suffix, e.g. `demo` for `mail.demo.example`. */
function registrableLabel(domain: string) {
  return getDomainWithoutSuffix(domain) ?? domain.split(".").at(-2) ?? domain;
}

function maxEdits(length: number) {
  if (length < 4) return 0;

  return length < 7 ? 1 : 2;
}

const notAlphanumeric = /[^\p{L}\p{M}\p{N}]/gu;

/**
 * The workspace domain that `senderDomain` imitates, if any. Compares the
 * registrable labels decoded from punycode by their UTS #39 skeletons, and
 * the whole registrable name without separators (`demo-examp1e.com` vs
 * `demo.example`); a few edits away (`nortwind`, `northvvind`) is close
 * enough for a longer name.
 */
export function lookalikeOf(
  senderDomain: string | null,
  workspaceDomains: readonly string[]
) {
  if (!senderDomain) return null;
  const unicode = domainToUnicode(senderDomain.toLocaleLowerCase());

  const senderOrg = domainToUnicode(
    (organizationalDomain(senderDomain) ?? senderDomain).toLocaleLowerCase()
  );

  const senderName = registrableLabel(senderOrg);
  const senderLabel = caseSkeletons(senderName);
  const senderFlat = skeleton(senderName.replaceAll(notAlphanumeric, ""));

  for (const workspace of workspaceDomains) {
    const own = workspace.toLocaleLowerCase();
    const ownOrg = organizationalDomain(own) ?? own;

    if (domainToUnicode(ownOrg) === senderOrg) continue;
    const ownName = registrableLabel(ownOrg);

    if (ownName.length < 3) continue;
    const ownLabel = caseSkeletons(ownName);
    const ownPlain = ownOrg.replaceAll(notAlphanumeric, "");
    const ownFlat = skeleton(ownPlain);

    // Same name under another suffix, or a homoglyph/punycode spelling of it.
    if (
      senderLabel[0] === ownLabel[0] ||
      senderLabel[1] === ownLabel[1] ||
      senderFlat === ownFlat
    ) {
      return { domain: unicode, resembles: own };
    }

    if (levenshtein(senderLabel[0], ownLabel[0]) <= maxEdits(ownName.length)) {
      return { domain: unicode, resembles: own };
    }

    if (
      ownPlain.length >= 6 &&
      levenshtein(senderFlat, ownFlat) <= maxEdits(ownPlain.length)
    ) {
      return { domain: unicode, resembles: own };
    }
  }

  return null;
}

// --- Display names ----------------------------------------------------------

/**
 * A display name's two skeletons (see `caseSkeletons`) as compared with the
 * workspace's names: invisible characters (format controls such as a
 * zero-width space, soft hyphen or word joiner, and variation selectors)
 * dropped, NFKC-normalized (full-width letters), punctuation and spacing
 * ignored. Accents and vowel signs stay, as the skeleton keeps them:
 * "Nguyen" and "Nguyễn" are not drawn alike.
 */
function personNameKeys(value: string | null | undefined) {
  const text = (value ?? "")
    .replaceAll(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "")
    .normalize("NFKC");

  return caseSkeletons(text).map((form) =>
    form.replaceAll(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim()
  );
}

/**
 * Internal names worth protecting: at least two words, so "Support" alone
 * never matches. Keyed by both skeletons of the name (`personNameKeys`), so
 * a copy spelled with look-alikes from any script matches as well.
 */
export function protectedNames(names: (string | null | undefined)[]) {
  const result = new Map<string, string>();

  for (const name of names) {
    const [lower, upper] = personNameKeys(name);

    if (name && lower.split(" ").length >= 2 && lower.length >= 5) {
      const shown = name.trim().replaceAll(/\s+/gu, " ");

      result.set(`lower ${lower}`, shown);
      result.set(`upper ${upper}`, shown);
    }
  }

  return result;
}

/** The internal person an external From display name copies, if any. */
export function impersonatedName(
  displayName: string | null | undefined,
  names: ReadonlyMap<string, string>
) {
  const [lower, upper] = personNameKeys(displayName);

  if (!lower) return null;

  return names.get(`lower ${lower}`) ?? names.get(`upper ${upper}`) ?? null;
}

/** `"ceo@ourco.com" <x@elsewhere.example>`: an address in the name that is not the sender. */
export function embeddedAddress(
  displayName: string | null | undefined,
  fromAddress: string
) {
  const match = displayName?.match(
    /[^\s<>"'()@]+@[a-z0-9.-]+\.[a-z]{2,}/iu
  )?.[0];

  if (!match) return null;

  return match.toLocaleLowerCase() === fromAddress.toLocaleLowerCase()
    ? null
    : match;
}
