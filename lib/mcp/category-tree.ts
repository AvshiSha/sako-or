/**
 * Where a category sits, as a caller needs to see it.
 *
 * The category tree has three levels (0 = department, 1 = sub, 2 = sub-sub) and
 * names repeat across it: nine outlet categories carry exactly the same `name`
 * as their full-price twin, so "מגפיים" alone identifies four different pages.
 * A search result that returned only a name and an id would therefore be
 * ambiguous in the one situation an SEO specialist is most likely to be in --
 * writing distinct copy for two pages that are nearly the same page.
 *
 * So every category this integration returns carries its level, its parent, its
 * full stored path and its breadcrumb in both languages. The breadcrumb is the
 * disambiguator a human reads; the path is the one the URL is built from.
 *
 * Pure on purpose: it takes plain records, so it is unit tested without a
 * database and reused by both the read and the write tools.
 */

import { categoryPublicUrl } from '@/lib/mcp/urls'

export interface CategoryTreeNode {
  id: string
  /** `LocalizedString`, or a bare string in legacy documents. */
  name?: { he?: string; en?: string } | string | null
  slug?: { he?: string; en?: string } | string | null
  path?: string | null
  level?: number | null
  parentId?: string | null
  isEnabled?: boolean
}

export interface CategoryAncestry {
  id: string
  /** 0 = category, 1 = sub-category, 2 = sub-sub-category. */
  level: number
  name: { he: string; en: string }
  path: string
  /** The path split up, so a caller can see which segment is which level. */
  pathSegments: string[]
  parentId: string | null
  parentName: { he: string; en: string } | null
  parentPath: string | null
  /** Root-first, including this category: the chain as names. */
  breadcrumb: { he: string; en: string }
  /** Root-first ids, including this category. */
  ancestorIds: string[]
  /**
   * Whether the category and every ancestor is enabled, i.e. whether the public
   * URL actually serves a page.
   *
   * Derived, not the stored `isEnabled` flag, and reported outside the editable
   * field set: it cannot be written here, and it is the difference between
   * "this copy will be read by Google next week" and "this copy is going
   * nowhere until somebody enables the category in the admin panel".
   */
  hasLivePage: boolean
  /** The ancestor that is switched off, when `hasLivePage` is false. */
  blockedBy: string | null
}

export const CATEGORY_MAX_DEPTH = 3

/** 0 / 1 / 2, named, so a result does not have to be decoded. */
export const CATEGORY_LEVEL_NAMES: Record<number, string> = {
  0: 'category',
  1: 'subcategory',
  2: 'sub-subcategory',
}

export function categoryLevelName(level: number): string {
  return CATEGORY_LEVEL_NAMES[level] ?? `level ${level}`
}

function localizedName(value: CategoryTreeNode['name']): { he: string; en: string } {
  if (typeof value === 'string') return { he: value, en: value }
  if (typeof value === 'object' && value !== null) {
    return {
      he: typeof value.he === 'string' ? value.he : '',
      en: typeof value.en === 'string' ? value.en : '',
    }
  }
  return { he: '', en: '' }
}

export function indexCategories<T extends CategoryTreeNode>(categories: T[]): Map<string, T> {
  return new Map(categories.map((category) => [category.id, category]))
}

/**
 * Walk a category to its root.
 *
 * Truncates rather than throwing on a broken parent reference. This is the
 * opposite of `buildChain` in lib/server/blog-collection.ts, and deliberately
 * so: there, a short chain would silently widen a product query, so a broken
 * tree has to be refused. Here the chain is descriptive -- a category with a
 * dangling `parentId` is still a real page with real SEO copy on it, and
 * refusing to read it would lock the specialist out of fixing the page over a
 * data fault somewhere above it.
 */
function chainOf<T extends CategoryTreeNode>(leaf: T, byId: Map<string, T>): T[] {
  const chain: T[] = [leaf]
  const seen = new Set<string>([leaf.id])
  let cursor: T | undefined = leaf

  while (chain.length <= CATEGORY_MAX_DEPTH) {
    const parentId = typeof cursor?.parentId === 'string' ? cursor.parentId.trim() : ''
    if (!parentId || seen.has(parentId)) break

    const parent = byId.get(parentId)
    if (!parent) break

    chain.unshift(parent)
    seen.add(parentId)
    cursor = parent
  }

  return chain
}

export function describeCategory<T extends CategoryTreeNode>(
  category: T,
  byId: Map<string, T>
): CategoryAncestry {
  const chain = chainOf(category, byId)
  const names = chain.map((node) => localizedName(node.name))
  const parent = chain.length > 1 ? chain[chain.length - 2] : null
  const path = String(category.path ?? '')

  const disabled = chain.find((node) => node.isEnabled === false)

  return {
    id: category.id,
    level: typeof category.level === 'number' ? category.level : chain.length - 1,
    name: localizedName(category.name),
    path,
    pathSegments: path ? path.split('/').filter(Boolean) : [],
    parentId: parent?.id ?? null,
    parentName: parent ? localizedName(parent.name) : null,
    parentPath: parent ? String(parent.path ?? '') || null : null,
    breadcrumb: {
      he: names.map((name) => name.he || name.en).join(' / '),
      en: names.map((name) => name.en || name.he).join(' / '),
    },
    ancestorIds: chain.map((node) => node.id),
    hasLivePage: !disabled,
    blockedBy: disabled ? String(disabled.path ?? disabled.id) : null,
  }
}

/**
 * The hierarchy block returned with every category, in search and on a read.
 *
 * Kept in one function so a search hit and a read describe the same category
 * identically -- a caller that disambiguated two "מגפיים" pages from a search
 * result must see the same breadcrumb when it reads one of them, or it cannot
 * tell whether it picked the right id.
 */
export function categoryContext(ancestry: CategoryAncestry): Record<string, unknown> {
  return {
    categoryId: ancestry.id,
    level: ancestry.level,
    levelName: categoryLevelName(ancestry.level),
    name: ancestry.name,
    path: ancestry.path,
    pathSegments: ancestry.pathSegments,
    parentId: ancestry.parentId,
    parentName: ancestry.parentName,
    parentPath: ancestry.parentPath,
    breadcrumb: ancestry.breadcrumb,
    urls: {
      he: categoryPublicUrl(ancestry.path, 'he'),
      en: categoryPublicUrl(ancestry.path, 'en'),
    },
    hasLivePage: ancestry.hasLivePage,
    ...(ancestry.hasLivePage ? {} : { disabledBranch: ancestry.blockedBy }),
  }
}

/**
 * Does this category match what the caller typed?
 *
 * Matched against both names, both slugs and the full path, because the
 * specialist works in Hebrew while every path and slug is latin -- and because
 * "women/shoes/boots" pasted out of a URL has to find the page it names.
 */
export function categoryMatches(category: CategoryTreeNode, needle: string): boolean {
  if (!needle) return true
  const query = needle.trim().toLowerCase()
  if (!query) return true

  const name = localizedName(category.name)
  const slug = localizedName(category.slug)
  const candidates = [
    name.he,
    name.en,
    slug.he,
    slug.en,
    String(category.path ?? ''),
    // A pasted URL carries locale and route prefixes the stored path does not.
    String(category.path ?? '').replace(/\//g, ' '),
  ]

  const normalizedQuery = query
    .replace(/^https?:\/\/[^/]+/, '')
    .replace(/^\/?(he|en)\/collection\//, '')
    .replace(/^\//, '')
    .replace(/\/$/, '')

  return candidates.some(
    (value) =>
      value && (value.toLowerCase().includes(query) || value.toLowerCase().includes(normalizedQuery))
  )
}
