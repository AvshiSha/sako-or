import test from 'node:test'
import assert from 'node:assert/strict'

import {
  categoryLevelName,
  categoryMatches,
  describeCategory,
  indexCategories,
  type CategoryTreeNode,
} from '@/lib/mcp/category-tree'

/**
 * Finding and distinguishing categories at all three levels.
 *
 * The case that matters is the one the real tree contains: nine outlet
 * categories carry exactly the same `name` as their full-price twin, so a
 * result identified by name alone is ambiguous and an editor can write copy
 * onto the wrong page. The breadcrumb and the path are what resolve it.
 */

const TREE: CategoryTreeNode[] = [
  { id: 'w', name: { he: 'נשים', en: 'Women' }, slug: { he: 'נשים', en: 'women' }, path: 'women', level: 0 },
  {
    id: 'w-shoes',
    name: { he: 'נעליים', en: 'Shoes' },
    slug: { he: 'נעליים', en: 'shoes' },
    path: 'women/shoes',
    level: 1,
    parentId: 'w',
  },
  {
    id: 'w-shoes-boots',
    name: { he: 'מגפיים', en: 'Boots' },
    slug: { he: 'מגפיים', en: 'boots' },
    path: 'women/shoes/boots',
    level: 2,
    parentId: 'w-shoes',
  },
  {
    id: 'w-outlet',
    name: { he: 'אאוטלט', en: 'Outlet' },
    slug: { he: 'אאוטלט', en: 'outlet' },
    path: 'women/outlet',
    level: 1,
    parentId: 'w',
  },
  {
    id: 'w-outlet-boots',
    // The same name as w-shoes-boots. This is the real shape of the data.
    name: { he: 'מגפיים', en: 'Boots' },
    slug: { he: 'מגפיים', en: 'outlet-boots' },
    path: 'women/outlet/outlet-boots',
    level: 2,
    parentId: 'w-outlet',
  },
  {
    id: 'm-hidden',
    name: { he: 'ארכיון', en: 'Archive' },
    path: 'men/archive',
    level: 1,
    parentId: 'm',
    isEnabled: false,
  },
  { id: 'm', name: { he: 'גברים', en: 'Men' }, path: 'men', level: 0 },
  {
    id: 'm-hidden-child',
    name: { he: 'נעלי ארכיון', en: 'Archive shoes' },
    path: 'men/archive/shoes',
    level: 2,
    parentId: 'm-hidden',
  },
]

const byId = indexCategories(TREE)
const describe = (id: string) => describeCategory(byId.get(id)!, byId)

// ── Hierarchy ─────────────────────────────────────────────────────────────

test('a level-0 category has no parent and a one-link breadcrumb', () => {
  const result = describe('w')
  assert.equal(result.level, 0)
  assert.equal(result.parentId, null)
  assert.equal(result.parentName, null)
  assert.deepEqual(result.breadcrumb, { he: 'נשים', en: 'Women' })
  assert.deepEqual(result.pathSegments, ['women'])
})

test('a level-1 category names its parent', () => {
  const result = describe('w-shoes')
  assert.equal(result.level, 1)
  assert.equal(result.parentId, 'w')
  assert.deepEqual(result.parentName, { he: 'נשים', en: 'Women' })
  assert.equal(result.parentPath, 'women')
  assert.deepEqual(result.breadcrumb, { he: 'נשים / נעליים', en: 'Women / Shoes' })
})

test('a level-2 category carries the whole chain', () => {
  const result = describe('w-shoes-boots')
  assert.equal(result.level, 2)
  assert.equal(result.parentId, 'w-shoes')
  assert.deepEqual(result.breadcrumb, {
    he: 'נשים / נעליים / מגפיים',
    en: 'Women / Shoes / Boots',
  })
  assert.deepEqual(result.ancestorIds, ['w', 'w-shoes', 'w-shoes-boots'])
  assert.deepEqual(result.pathSegments, ['women', 'shoes', 'boots'])
})

test('two categories with the same name are told apart by breadcrumb and path', () => {
  const shoes = describe('w-shoes-boots')
  const outlet = describe('w-outlet-boots')

  assert.deepEqual(shoes.name, outlet.name, 'the fixture must actually share a name')
  assert.notEqual(shoes.breadcrumb.he, outlet.breadcrumb.he)
  assert.notEqual(shoes.path, outlet.path)
})

test('the level is named, not just numbered', () => {
  assert.equal(categoryLevelName(0), 'category')
  assert.equal(categoryLevelName(1), 'subcategory')
  assert.equal(categoryLevelName(2), 'sub-subcategory')
})

test('a missing level is derived from the chain', () => {
  const nodes: CategoryTreeNode[] = [
    { id: 'a', name: { he: 'א', en: 'A' }, path: 'a' },
    { id: 'b', name: { he: 'ב', en: 'B' }, path: 'a/b', parentId: 'a' },
  ]
  const index = indexCategories(nodes)
  assert.equal(describeCategory(index.get('b')!, index).level, 1)
})

// ── Live pages ────────────────────────────────────────────────────────────

test('a disabled category reports no live page', () => {
  const result = describe('m-hidden')
  assert.equal(result.hasLivePage, false)
  assert.equal(result.blockedBy, 'men/archive')
})

test('a category under a disabled branch reports no live page, naming the ancestor', () => {
  // The child is enabled; the page is still unreachable. Writing SEO copy onto
  // it is legitimate but will not do anything until somebody enables the parent,
  // and that is worth saying rather than leaving to be discovered.
  const result = describe('m-hidden-child')
  assert.equal(result.hasLivePage, false)
  assert.equal(result.blockedBy, 'men/archive')
})

test('an enabled branch reports a live page', () => {
  assert.equal(describe('w-shoes-boots').hasLivePage, true)
})

// ── Broken trees ──────────────────────────────────────────────────────────

test('a dangling parent truncates the chain instead of failing the read', () => {
  // The opposite of buildChain in lib/server/blog-collection.ts, where a short
  // chain would silently widen a product query. Here the chain is descriptive:
  // a category with a broken parent reference is still a real page with real
  // copy on it, and the specialist must not be locked out of fixing it.
  const nodes: CategoryTreeNode[] = [
    { id: 'orphan', name: { he: 'יתום', en: 'Orphan' }, path: 'x/orphan', level: 1, parentId: 'gone' },
  ]
  const index = indexCategories(nodes)
  const result = describeCategory(index.get('orphan')!, index)

  assert.equal(result.parentId, null)
  assert.equal(result.breadcrumb.en, 'Orphan')
})

test('a parent cycle does not hang the walk', () => {
  const nodes: CategoryTreeNode[] = [
    { id: 'a', name: { he: 'א', en: 'A' }, path: 'a', parentId: 'b' },
    { id: 'b', name: { he: 'ב', en: 'B' }, path: 'b', parentId: 'a' },
  ]
  const index = indexCategories(nodes)
  const result = describeCategory(index.get('a')!, index)
  assert.ok(result.ancestorIds.length <= 3)
})

test('a legacy string name is read without crashing', () => {
  const nodes: CategoryTreeNode[] = [{ id: 'a', name: 'Women', path: 'women', level: 0 }]
  const index = indexCategories(nodes)
  assert.deepEqual(describeCategory(index.get('a')!, index).name, { he: 'Women', en: 'Women' })
})

// ── Matching ──────────────────────────────────────────────────────────────

test('a Hebrew name matches', () => {
  assert.equal(categoryMatches(byId.get('w-shoes-boots')!, 'מגפיים'), true)
})

test('an English name matches, case-insensitively', () => {
  assert.equal(categoryMatches(byId.get('w-shoes-boots')!, 'BOOTS'), true)
})

test('a full stored path matches', () => {
  assert.equal(categoryMatches(byId.get('w-shoes-boots')!, 'women/shoes/boots'), true)
})

test('a slug matches', () => {
  assert.equal(categoryMatches(byId.get('w-outlet-boots')!, 'outlet-boots'), true)
})

test('a pasted public URL finds the category it names', () => {
  // The specialist works from Search Console and will paste a URL.
  for (const query of [
    'https://www.sako-or.com/he/collection/women/shoes/boots',
    '/he/collection/women/shoes/boots',
    'he/collection/women/shoes/boots',
  ]) {
    assert.equal(
      categoryMatches(byId.get('w-shoes-boots')!, query),
      true,
      `${query} should match`
    )
  }
})

test('an unrelated query does not match', () => {
  assert.equal(categoryMatches(byId.get('w-shoes-boots')!, 'sandals'), false)
})

test('an empty query matches everything, so search with no query lists the tree', () => {
  assert.equal(categoryMatches(byId.get('w')!, ''), true)
  assert.equal(categoryMatches(byId.get('w')!, '   '), true)
})
