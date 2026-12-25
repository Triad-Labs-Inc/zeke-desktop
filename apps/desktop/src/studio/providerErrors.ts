/** An HTTP status, and not the same digits in "Limit 500, Used 429". */
export const httpStatusSource = (codes: string): string =>
  String.raw`(?:^|\b(?:status|error|code|https?|rejected)\b)[\s:("'=]{0,8}(?:${codes})\b`;

const needsPersonPattern = new RegExp(
  `insufficient_quota|credit balance|out of (?:usage )?credits|credits? (?:required|depleted|ran out)|spend(?:ing)?[ _-]?(?:cap|limit)|shared budget|out of budget|prepaid|payment required|not (?:logged|signed) in|log[ -]?in required|unauthori[sz]ed|unauthenticated|invalid api key|upgrade to Plus: |${httpStatusSource("401|402")}`,
  "i",
);

/**
 * Whether only the person can put an AI provider's error right: sign in, add
 * credit, raise a spend limit. Waiting or trying again brings none of it back,
 * even when a time is given with it.
 */
export const needsPersonForProvider = (text: string): boolean => needsPersonPattern.test(text);
