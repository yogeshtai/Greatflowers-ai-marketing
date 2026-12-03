import { test } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildWikiPrompt, resolveWikiLinks, selectWikiSubject, validateWiki, WIKI_SUBJECTS } from "./wiki.generator.js";
import { buildWikiImagePrompt, optimizeWikiImage, wikiImagePath, WIKI_IMAGE_HEIGHT, WIKI_IMAGE_MIME_TYPE, WIKI_IMAGE_WIDTH } from "./wiki.image.js";
import { beginWikiImageRegeneration, endWikiImageRegeneration, isWikiDraftImagePending } from "./wiki.jobs.js";
import { buildWikiPublishPayload, publishWikiDraft, wikiPublishAfterFor } from "./wiki.publisher.js";
import { addWikiDraft, updateWikiDraft } from "./wiki.store.js";
import { greatflowers } from "./projects/index.js";

const { wikiDraftCron: WIKI_DRAFT_CRON, wikiRecoveryCrons: WIKI_RECOVERY_CRONS } = greatflowers.schedule;

const products = [
  { id: 7, name: "Rose Garden Bouquet", slug: "rose-garden", price: 50, imageUrl: "rose.webp", description: "Red roses arranged with greenery." },
  { id: 8, name: "White Lily Bouquet", slug: "white-lily", price: 45, imageUrl: "lily.webp", description: "White lilies in a clear glass vase." },
  { id: 9, name: "Pink Rose Bouquet", slug: "pink-rose-bouquet", price: 59.97, imageUrl: "pink-rose.webp", description: "Pink roses arranged in a vase." },
];
const subject = WIKI_SUBJECTS[0]!;
const paragraph = `<p>${"Roses are recognized by layered petals and are traditionally associated with many different sentiments. ".repeat(11)}</p>`;
const html = [
  "Overview", "Identification", "Varieties", "Colors and Meanings", "Season and Availability", "Cut Flower Care", "Design Uses", "Gifting", "Frequently Asked Questions",
].map((heading, index) => `<h2>${heading}</h2>${paragraph}${index === 2 ? '<p>See the <a href="PRODUCT:7">Rose Garden Bouquet</a> as one available example.</p>' : index === 6 ? '<p>Compare it with the <a href="PRODUCT:9">Pink Rose Bouquet</a>.</p>' : ""}`).join("") + '<p>Browse <a href="HOME">Great Flowers</a> for related arrangements.</p>';
const base = {
  title: "Roses",
  slug: "roses",
  botanicalName: "Rosa",
  authorName: "Mason Thomas",
  description: "Roses are layered flowering plants valued in gardens, floral design and gifts, with forms and colors suited to many different settings.",
  metaTitle: "Roses: Meanings, Varieties and Care",
  metaDescription: "Learn how to recognize roses, understand their traditional color meanings, care for cut stems and choose them for arrangements and thoughtful gifts.",
  productIds: [7, 9],
  heroProductId: 7,
  imageConcept: "A richly detailed garden rose bloom sits off-center beside one opening bud and a leafy stem on warm natural linen in soft window light.",
  html,
};

test("wiki subject selection prefers catalog relevance and treats singular aliases as existing", () => {
  assert.equal(selectWikiSubject([], products).title, "Roses");
  assert.equal(selectWikiSubject(["Rose"], products).title, "Lilies");
  assert.equal(selectWikiSubject(["Roses"], [{ ...products[0]!, name: "Calla Lily Bouquet", description: "White calla lilies." }]).title, "Calla Lilies");
  assert.equal(selectWikiSubject(["Chrysanthemums"], [{ ...products[0]!, name: "Fall Pumpkin Bloom", description: "Spider mums with solidago." }]).title, "Goldenrod");
  assert.notEqual(selectWikiSubject(["Baby's Breath (Gypsophila)"], [{ ...products[0]!, name: "White Tribute", description: "Delicate baby's breath with fresh greenery." }]).title, "Baby's Breath");
  assert.notEqual(selectWikiSubject(["Orchid (Phalaenopsis)"], [{ ...products[0]!, name: "Purple Orchid", description: "Purple orchids." }]).title, "Orchids");
  assert.equal(selectWikiSubject([], []).title, "Roses");
});

test("wiki continues with an educational subject after catalog-supported subjects are exhausted", () => {
  const selected = selectWikiSubject(["Roses", "Lilies"], products);
  assert.equal(selected.title, "Tulips");
  const prompt = buildWikiPrompt(greatflowers, selected, [], ["Roses", "Lilies"]);
  assert.match(prompt, /No verified catalog products match this subject/);
  assert.match(prompt, /"productIds":\[\],"heroProductId":null/);
  assert.doesNotMatch(prompt, /Choose 1-4|heroProductId must be one of productIds/);
  assert.throws(() => selectWikiSubject(WIKI_SUBJECTS.map((item) => item.title), products), /All configured wiki subjects already exist/);
});

test("educational wiki validates without products but rejects invented products and mismatched hero IDs", () => {
  const educational = { ...base, productIds: [], heroProductId: null, html: html.replace(/<p>(?:See the|Compare it with the).*?<\/p>/g, "") };
  const context = { project: greatflowers, subject, existingTitles: [], existingSlugs: [], products: [], base: "https://greatflowers.net" };
  const wiki = validateWiki(JSON.stringify(educational), context);
  assert.deepEqual(wiki.productIds, []);
  assert.equal(wiki.heroProductId, null);
  assert.match(wiki.html, /href="https:\/\/greatflowers.net\/"/);
  assert.throws(() => validateWiki(JSON.stringify({ ...educational, productIds: [7], heroProductId: 7 }), context), /unknown catalog product/);
  assert.throws(() => validateWiki(JSON.stringify({ ...educational, heroProductId: 7 }), context), /heroProductId/);
  assert.throws(() => validateWiki(JSON.stringify({ ...base, heroProductId: null }), { ...context, products }), /heroProductId/);
  assert.throws(() => validateWiki(JSON.stringify({ ...educational, html }), context), /not listed in productIds/);
  assert.throws(() => validateWiki(JSON.stringify(educational), { ...context, products }), /Select at least one/);
  const payload = buildWikiPublishPayload(greatflowers, { ...wiki, id: "education", status: "approved", createdAt: "", updatedAt: "", attempts: 0, environment: "example.test" }, 42, 0);
  assert.deepEqual(payload.products, []);
  assert.equal(payload.wiki_thumbnail_id, 42);
  assert.doesNotMatch(payload.content, /<figure|From \$/);
});

test("valid wiki output resolves verified product and home links", () => {
  const wiki = validateWiki(JSON.stringify(base), { project: greatflowers, subject, existingTitles: [], existingSlugs: [], products, base: "https://greatflowers.net" });
  assert.match(wiki.html, /greatflowers\.net\/product\/rose-garden\//);
  assert.match(wiki.html, /href="https:\/\/greatflowers\.net\/"/);
});

test("educational wiki publishing requires a botanical image and sends no product relations", async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "wiki-education-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const settings: Record<string, string> = { GF_ADMIN_API_URL: "https://wiki.test/api/admin", GF_ADMIN_EMAIL: "test@example.test", GF_ADMIN_PASSWORD: "test-only" };
  const project = { ...greatflowers, dataDir: path.relative(process.cwd(), dataDir), env: (name: string) => settings[name] };
  const draft = await addWikiDraft(project, { ...base, html: html.replace(/<p>(?:See the|Compare it with the).*?<\/p>/g, ""), productIds: [], heroProductId: null, environment: "wiki.test" });
  await updateWikiDraft(project, draft.id, (current) => ({ ...current, status: "approved" }));
  const writes: Array<{ pathname: string; body: any }> = [];
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname.endsWith("/login")) return Response.json({ access_token: "test-only" });
    assert.doesNotMatch(pathname, /\/product/, "educational entries must not depend on product lookup");
    if (!init?.method || init.method === "GET") return Response.json([]);
    if (pathname.endsWith("/attachment")) {
      assert.ok(init.body instanceof FormData);
      writes.push({ pathname, body: "image" });
      return Response.json([{ id: 42 }]);
    }
    const body = JSON.parse(String(init.body));
    writes.push({ pathname, body });
    return Response.json({ id: 99 });
  });
  const missingImage = await publishWikiDraft(project, draft.id);
  assert.match(missingImage!.error!, /Generate its AI image before publishing/);
  assert.equal(writes.length, 0, "do not create a remote wiki without an image");
  const file = wikiImagePath(project, draft.id);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, await sharp({ create: { width: 8, height: 8, channels: 3, background: "white" } }).jpeg().toBuffer());
  const published = await publishWikiDraft(project, draft.id);
  assert.equal(published!.status, "published");
  assert.equal(published!.remoteId, 99);
  const contentWrites = writes.filter((entry) => entry.body !== "image");
  assert.equal(contentWrites.length, 2, "create hidden, then update the full wiki payload");
  for (const entry of contentWrites) {
    assert.deepEqual(entry.body.products, []);
    assert.equal(entry.body.wiki_thumbnail_id, 42);
    assert.doesNotMatch(entry.body.content, /<figure/);
  }
});

test("wrapped wiki JSON is recovered and wrong roots produce a concise repair error", () => {
  const context = { project: greatflowers, subject, existingTitles: [], existingSlugs: [], products, base: "https://greatflowers.net" };
  const wiki = validateWiki(JSON.stringify({ result: { wiki: base } }), context);
  assert.equal(wiki.title, "Roses");
  assert.throws(
    () => validateWiki(JSON.stringify({ success: false, validation: [{ expected: "string", path: ["title"] }] }), context),
    /No complete Wiki JSON object was returned.*Received keys: success, validation/,
  );
});

test("existing one-product wiki drafts remain valid", () => {
  const oneProductHtml = html.replace(/<p>Compare it with the <a href="PRODUCT:9">Pink Rose Bouquet<\/a>\.<\/p>/, "");
  const wiki = validateWiki(JSON.stringify({ ...base, productIds: [7], html: oneProductHtml }), {
    project: greatflowers, subject, existingTitles: [], existingSlugs: [], products, base: "https://greatflowers.net",
  });
  assert.deepEqual(wiki.productIds, [7]);
});

test("wiki validation rejects changed subject identity and unknown links", () => {
  assert.throws(() => validateWiki(JSON.stringify({ ...base, title: "Rose Guide" }), { project: greatflowers, subject, existingTitles: [], existingSlugs: [], products, base: "https://greatflowers.net" }), /title must be exactly/);
  assert.throws(() => resolveWikiLinks(greatflowers, '<p><a href="https://example.com">source</a></p>', products, "https://greatflowers.net"), /not allowed/);
});

test("wiki validation rejects brand duplication, unsupported markup and unselected product links", () => {
  const context = { project: greatflowers, subject, existingTitles: [], existingSlugs: [], products, base: "https://greatflowers.net" };
  assert.throws(() => validateWiki(JSON.stringify({ ...base, metaTitle: "Roses and Their Meanings | Great Flowers" }), context), /brand name/);
  assert.throws(() => validateWiki(JSON.stringify({ ...base, html: html.replace("<p>", '<p style="color:red">') }), context), /unsupported tags or attributes/);
  assert.throws(() => validateWiki(JSON.stringify({ ...base, html: html.replace('href="HOME"', 'href="PRODUCT:8"') }), context), /not listed in productIds/);
  assert.throws(() => validateWiki(JSON.stringify({ ...base, productIds: [7, 7] }), context), /unique/);
});

test("wiki prompt fixes the subject and requires conservative factual writing", () => {
  const prompt = buildWikiPrompt(greatflowers, subject, products, []);
  assert.match(prompt, /ASSIGNED SUBJECT/);
  assert.match(prompt, /title must be exactly "Roses"/);
  assert.match(prompt, /Do not give medical, edible-use or pet-safety advice/);
  assert.match(prompt, /traditionally associated/);
  assert.match(prompt, /Return this object itself at the top level/);
});

test("wiki slugs remove apostrophes instead of splitting the word", () => {
  const babysBreath = WIKI_SUBJECTS.find((entry) => entry.title === "Baby's Breath")!;
  assert.match(buildWikiPrompt(greatflowers, babysBreath, products, []), /Slug: babys-breath/);
});

test("wiki image prompt uses the storefront's 4:3 slot and forbids text", () => {
  const prompt = buildWikiImagePrompt(greatflowers, base);
  assert.match(prompt, /4:3/);
  assert.match(prompt, /botanically recognizable/);
  assert.match(prompt, /no text/);
});
test("wiki images are encoded as correctly sized progressive JPEGs", async () => {
  const source = await sharp({ create: { width: 80, height: 80, channels: 3, background: "#f3eadc" } }).png().toBuffer();
  const output = await optimizeWikiImage(source);
  const metadata = await sharp(output).metadata();
  assert.equal(WIKI_IMAGE_MIME_TYPE, "image/jpeg");
  assert.equal(metadata.format, "jpeg");
  assert.equal(metadata.width, WIKI_IMAGE_WIDTH);
  assert.equal(metadata.height, WIKI_IMAGE_HEIGHT);
  assert.equal(metadata.isProgressive, true);
});

test("manual image regeneration is exposed as pending to approval and publishing", () => {
  const draft = { id: "1f769b3f-21f6-4aa0-95b6-0c818b09c585", createdAt: new Date(0).toISOString() };
  assert.equal(beginWikiImageRegeneration(draft.id), true);
  assert.equal(beginWikiImageRegeneration(draft.id), false);
  assert.equal(isWikiDraftImagePending(greatflowers, draft), true);
  endWikiImageRegeneration(draft.id);
  assert.equal(isWikiDraftImagePending(greatflowers, draft), false);
});

test("wiki publish mode defaults to immediate and supports scheduled mode", () => {
  const now = new Date("2026-10-12T12:00:00Z");
  try {
    delete process.env.WIKI_PUBLISH_MODE;
    assert.equal(wikiPublishAfterFor(greatflowers, now).toISOString(), now.toISOString());
    process.env.WIKI_PUBLISH_MODE = "scheduled";
    assert.equal(wikiPublishAfterFor(greatflowers, now).toISOString(), "2026-10-12T14:00:00.000Z");
  } finally {
    delete process.env.WIKI_PUBLISH_MODE;
  }
});

test("wiki generation retries later on scheduled evenings", () => {
  assert.equal(WIKI_DRAFT_CRON, "0 19 * * 2,4,6");
  assert.deepEqual(WIKI_RECOVERY_CRONS, ["30 19 * * 2,4,6", "0,30 20-23 * * 2,4,6"]);
});

test("wiki publish payload attaches products and removes legacy inline embeds", () => {
  const draft = {
    ...base,
    id: "1f769b3f-21f6-4aa0-95b6-0c818b09c585",
    status: "approved" as const,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    attempts: 0,
    environment: "example.test",
    html: `${base.html}<div class="blog-product-embed" data-product-id="7"></div>`,
  };
  const payload = buildWikiPublishPayload(greatflowers, draft, 42, 1, [products[0]!, products[2]!], "https://greatflowers.net");
  assert.deepEqual(payload.products, [7, 9]);
  assert.equal(payload.wiki_thumbnail_id, 42);
  assert.equal(payload.status, 1);
  assert.doesNotMatch(payload.content, /blog-product-embed/);
  assert.match(payload.content, /^<p><strong>Same Day Delivery<\/strong>&nbsp;<\/p>/);
  assert.match(payload.content, /<figure class="image"><img src="rose\.webp" alt="Rose Garden Bouquet"><\/figure>/);
  assert.match(payload.content, /href="https:\/\/greatflowers\.net\/product\/rose-garden"/);
  assert.match(payload.content, /<strong>From \$50\.00<\/strong>/);
  assert.match(payload.content, /<figure class="image"><img src="pink-rose\.webp" alt="Pink Rose Bouquet"><\/figure>/);
  assert.match(payload.content, /href="https:\/\/greatflowers\.net\/product\/pink-rose-bouquet"/);
  assert.match(payload.content, /<strong>From \$59\.97<\/strong>/);
});
