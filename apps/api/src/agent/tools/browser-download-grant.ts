import { BrowserReportSchema } from '@along/contracts';
import { z } from 'zod';

const downloadGrantSchema = z.strictObject({
  url: BrowserReportSchema.shape.source_url,
  label: z.string().min(1).max(128),
  cutoff: BrowserReportSchema.shape.cutoff.refine((date) => !date.startsWith('0000-')),
});

export type BrowserDownloadGrant = z.infer<typeof downloadGrantSchema>;

export function downloadGrantMatches(input: unknown, grant: BrowserDownloadGrant): boolean {
  const parsed = downloadGrantSchema.safeParse(input);
  return (
    parsed.success &&
    parsed.data.url === grant.url &&
    parsed.data.label === grant.label &&
    parsed.data.cutoff === grant.cutoff
  );
}

// Match a complete direct instruction, not independent tokens scattered through
// examples, quotation, or a request to analyze someone else's instructions.
const openPage =
  /^(?:请\s*|請\s*|please\s+)?(?:打开(?:网页|页面)?|打開(?:網頁|頁面)?|访问|訪問|前往|open(?: the page)?|visit|go to)\s+(?:<(https:\/\/[^<>\s]+)>|(https:\/\/[^<>\s，；]+?))(?=\s|[，,。；;])/iu;
const clickLink =
  /^(?:\s*[,，。；;]\s*|\s+)(?:(?:请|請|然后|然後|再|并|並)\s*|(?:please|then|and)\s+)*(?:点击|點擊|单击|單擊|click(?:\s+on)?)(?=\s|["'`]|\P{ASCII})\s*(?:(?:名为|名為|链接|連結)\s*|the link (?:named|labeled|labelled)\s+)?/iu;
const visibleLabel =
  /^(?:「([^」\r\n]+)」|『([^』\r\n]+)』|“([^”\r\n]+)”|"([^"\r\n]+)"|'([^'\r\n]+)'|`([^`\r\n]+)`|([^「『“"'`，。；、,;.!！?？\r\n]+?))(?:\s*的(?:下载|下載)?(?:链接|連結)|\s+link)?(?=\s*[,，。；;]|\s+(?:as of|cutoff)\b)/iu;
const cutoffDate =
  /^(?:\s*[,，。；;]\s*|\s+)(?:截至|截止(?:到)?|按|as of|cutoff(?: date)?)\s*[:：]?\s*(\d{4}-\d{2}-\d{2})/iu;
const reportSummary =
  /^(?:\s*(?:统计|統計|计算|計算)(?:未完成的)?(?:逾期(?:未完成)?(?:任务|任務)?|任务逾期情况|任務逾期情況)|\s+(?:and\s+)?(?:count|report|calculate)\s+(?:the\s+)?overdue(?:\s+tasks)?)/iu;
const reportDelivery =
  /^(?:\s*[,，]?\s*(?:给我一份(?:统计|統計)?报告|給我一份(?:统计|統計)?報告|生成(?:一份)?(?:统计|統計)?(?:报告|報告)|(?:and\s+)?(?:give me|generate)\s+a\s+report))?\s*[。.!！]?\s*$/iu;
const indirectLabel =
  /不要|不必|别点击|別點擊|无需|無需|禁止|示例|举例|舉例|例如|\b(?:not|never|don't|avoid|example)\b/iu;
const clickWord = /点击|點擊|单击|單擊|\bclick\b/iu;
const downloadWord = /下载|下載|\bcsv\b|\bdownload\b/iu;
const reportWord = /逾期|\boverdue\b/iu;

export function requestsBrowserDownload(text: string): boolean {
  return clickWord.test(text) && (downloadWord.test(text) || reportWord.test(text));
}

/** Bind a single exact target to the latest message before the model sees any tools. */
export function browserDownloadGrant(text: string) {
  if (/^(?: {4}|\t)/mu.test(text)) return null;
  const instruction = text.trimStart();
  const page = openPage.exec(instruction);
  if (!page) return null;
  let tail = instruction.slice(page[0].length);
  const click = clickLink.exec(tail);
  if (!click) return null;
  tail = tail.slice(click[0].length);
  const match = visibleLabel.exec(tail);
  const label = match?.slice(1).find((part) => part !== undefined);
  if (!match || !label) return null;
  if (match[7] !== undefined && (!downloadWord.test(label) || indirectLabel.test(label)))
    return null;
  tail = tail.slice(match[0].length);
  const date = cutoffDate.exec(tail);
  if (!date) return null;
  tail = tail.slice(date[0].length).replace(reportSummary, '');
  if (!reportDelivery.test(tail)) return null;
  const parsed = downloadGrantSchema.safeParse({
    url: page[1] ?? page[2],
    label: match[7] === undefined ? label : label.trim(),
    cutoff: date[1],
  });
  return parsed.success ? parsed.data : null;
}
