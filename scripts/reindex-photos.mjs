// Rebuild the KV photo index from Cloudinary assets in the wedding-photos folder.
// Usage: node --env-file=.env.local scripts/reindex-photos.mjs [--dry-run]
//
// Uploader names were only stored in KV and cannot be recovered, so every
// restored record gets the fallback name below.

const FALLBACK_UPLOADER = "Wedding Guest";
const FOLDER = "wedding-photos";
const dryRun = process.argv.includes("--dry-run");

const cloudName = process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME;
const apiKey = process.env.CLOUDINARY_API_KEY;
const apiSecret = process.env.CLOUDINARY_API_SECRET;
const kvUrl = process.env.UPSTASH_KV_REST_API_URL || process.env.KV_REST_API_URL;
const kvToken = process.env.UPSTASH_KV_REST_API_TOKEN || process.env.KV_REST_API_TOKEN;

if (!cloudName || !apiKey || !apiSecret || !kvUrl || !kvToken) {
  console.error("Missing Cloudinary or KV environment variables.");
  process.exit(1);
}

const auth = "Basic " + Buffer.from(`${apiKey}:${apiSecret}`).toString("base64");

async function fetchAllAssets() {
  const assets = [];
  let cursor;
  do {
    const body = {
      expression: `resource_type:image AND asset_folder="${FOLDER}"`,
      max_results: 500,
      sort_by: [{ created_at: "asc" }],
      ...(cursor ? { next_cursor: cursor } : {}),
    };
    const res = await fetch(`https://api.cloudinary.com/v1_1/${cloudName}/resources/search`, {
      method: "POST",
      headers: { Authorization: auth, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Cloudinary search failed: ${res.status} ${await res.text()}`);
    const data = await res.json();
    assets.push(...data.resources);
    cursor = data.next_cursor;
  } while (cursor);
  return assets;
}

async function kvPipeline(commands) {
  const res = await fetch(`${kvUrl}/pipeline`, {
    method: "POST",
    headers: { Authorization: `Bearer ${kvToken}`, "Content-Type": "application/json" },
    body: JSON.stringify(commands),
  });
  if (!res.ok) throw new Error(`KV pipeline failed: ${res.status} ${await res.text()}`);
  return res.json();
}

const mimeFor = (format) =>
  ({ jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", heic: "image/heic" })[format] ||
  `image/${format}`;

const assets = await fetchAllAssets();
console.log(`Found ${assets.length} assets in ${FOLDER} (oldest first).`);

const records = assets.map((a) => {
  const createdMs = new Date(a.created_at).getTime();
  const id = `${createdMs}-${a.public_id.slice(0, 7)}`;
  return {
    id,
    uploaderName: FALLBACK_UPLOADER,
    fileName: `${a.display_name || a.filename || a.public_id}.${a.format}`,
    blobUrl: a.secure_url,
    uploadedAt: new Date(createdMs).toISOString(),
    fileSize: a.bytes,
    mimeType: mimeFor(a.format),
  };
});

if (dryRun) {
  console.log(JSON.stringify(records.slice(0, 3), null, 2));
  console.log(`Dry run: would write ${records.length} records.`);
  process.exit(0);
}

// Photo index is a list with newest at the head (lpush). Pushing oldest-first
// reproduces that order.
const commands = [["DEL", "photo-ids"]];
for (const r of records) {
  commands.push(["SET", `photo:${r.id}`, JSON.stringify(r)]);
  commands.push(["LPUSH", "photo-ids", r.id]);
}
const results = await kvPipeline(commands);
const errors = results.filter((r) => r.error);
if (errors.length) {
  console.error("Some commands failed:", errors.slice(0, 5));
  process.exit(1);
}
const [{ result: count }] = await kvPipeline([["LLEN", "photo-ids"]]);
console.log(`Done. photo-ids now has ${count} entries.`);
