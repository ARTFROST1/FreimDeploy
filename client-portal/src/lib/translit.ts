/**
 * GOST-like Russian to Latin transliteration table (lowercase keys)
 */
const TRANSLIT_MAP: Record<string, string> = {
  // Cyrillic lowercase
  а: 'a',
  б: 'b',
  в: 'v',
  г: 'g',
  д: 'd',
  е: 'e',
  ё: 'yo',
  ж: 'zh',
  з: 'z',
  и: 'i',
  й: 'y',
  к: 'k',
  л: 'l',
  м: 'm',
  н: 'n',
  о: 'o',
  п: 'p',
  р: 'r',
  с: 's',
  т: 't',
  у: 'u',
  ф: 'f',
  х: 'h',
  ц: 'ts',
  ч: 'ch',
  ш: 'sh',
  щ: 'sch',
  ъ: '',
  ы: 'y',
  ь: '',
  э: 'e',
  ю: 'yu',
  я: 'ya',
};

/**
 * Transliterates Russian text to Latin and converts to URL-safe slug format.
 * - Converts to lowercase
 * - Transliterates Cyrillic characters using GOST-like mapping
 * - Replaces non-alphanumeric sequences with single dash
 * - Trims leading/trailing dashes
 * - Limits to 64 characters
 *
 * @param title - The text to slugify
 * @returns URL-safe slug (matches ^[a-z0-9-]{1,64}$ or empty string if nothing remains)
 */
export function slugify(title: string): string {
  // Convert to lowercase first
  const lower = title.toLowerCase();

  // Transliterate Cyrillic characters
  let transliterated = '';
  for (const char of lower) {
    transliterated += TRANSLIT_MAP[char] ?? char;
  }

  // Replace sequences of non-alphanumeric characters with a single dash
  const dashed = transliterated.replace(/[^a-z0-9]+/g, '-');

  // Remove leading and trailing dashes
  const trimmed = dashed.replace(/^-+|-+$/g, '');

  // Truncate to 64 characters and remove any trailing dashes
  const truncated = trimmed.slice(0, 64);
  const result = truncated.replace(/-+$/, '');

  return result;
}

/**
 * Generates a unique slug from a title, checking against existing slugs.
 * If the base slug already exists, appends -2, -3, etc. until unique.
 * If the base slug is empty, defaults to 'item'.
 *
 * @param title - The text to generate slug from
 * @param existing - Set of existing slugs to avoid collisions
 * @returns Unique slug string
 */
export function uniqueSlug(title: string, existing: Set<string>): string {
  let baseSlug = slugify(title);

  // If base slug is empty, use 'item'
  if (!baseSlug) {
    baseSlug = 'item';
  }

  // If not in existing set, return as-is
  if (!existing.has(baseSlug)) {
    return baseSlug;
  }

  // Find next available numbered variant, ensuring total length stays within 64 chars
  let counter = 2;
  while (true) {
    const suffix = `-${counter}`;
    // Trim base to ensure total length doesn't exceed 64
    const trimmedBase = baseSlug.slice(0, 64 - suffix.length).replace(/-+$/, '');
    const candidate = trimmedBase + suffix;

    if (!existing.has(candidate)) {
      return candidate;
    }
    counter++;
  }
}
