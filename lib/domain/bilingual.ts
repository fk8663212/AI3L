/** A copied map repeats the student's English when the drawing has no Chinese. */
export const hasOwnChinese = (en: string, zh: string) => zh.trim() !== "" && zh.trim() !== en.trim();

/** "English · 中文", or just the English when there is no separate Chinese. */
export const bilingual = (en: string, zh: string) => (hasOwnChinese(en, zh) ? `${en} · ${zh}` : en);
