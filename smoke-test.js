// Smoke test for a no-AVX mongod build. Run with:
//   mongosh --quiet mongodb://127.0.0.1:27017/smoke smoke-test.js
// Phase 1 (default) writes and checks data; set PHASE=verify after a restart
// to check the data survived.
const phase = (typeof process !== "undefined" && process.env.PHASE) || "write";
let failures = 0;
function check(name, cond, detail) {
  print((cond ? "PASS " : "FAIL ") + name + (detail !== undefined ? "  " + JSON.stringify(detail) : ""));
  if (!cond) failures++;
}

const d = db.getSiblingDB("smoke");

if (phase === "write") {
  const bi = d.adminCommand({ buildInfo: 1 });
  check("version is 8.0.38", bi.version === "8.0.38", bi.version);
  check("storage engine wiredTiger", d.serverStatus().storageEngine.name === "wiredTiger");

  d.dropDatabase();

  // CRUD + indexes
  const docs = [];
  for (let i = 0; i < 20000; i++) {
    docs.push({ _id: i, sku: "SKU-" + (i % 500), price: (i % 97) * 1.5, qty: i % 13,
                tags: ["t" + (i % 7), "t" + (i % 11)], title: "product number " + i + (i % 3 === 0 ? " red shoe" : " blue shirt"),
                created: new Date(2024, 0, 1 + (i % 365)) });
  }
  const ins = d.products.insertMany(docs);
  check("insertMany 20000", Object.keys(ins.insertedIds).length === 20000);
  d.products.createIndex({ sku: 1, price: -1 });
  d.products.createIndex({ tags: 1 });
  d.products.createIndex({ title: "text" });
  check("count", d.products.countDocuments({}) === 20000);
  check("index find", d.products.find({ sku: "SKU-42" }).count() === 40);
  const plan = d.products.find({ sku: "SKU-42" }).explain().queryPlanner.winningPlan;
  check("uses IXSCAN", JSON.stringify(plan).includes("IXSCAN"));
  check("multikey find", d.products.countDocuments({ tags: "t3" }) > 0);
  d.products.updateMany({ qty: 0 }, { $inc: { price: 100 }, $set: { flag: true } });
  check("updateMany", d.products.countDocuments({ flag: true }) === Math.ceil(20000 / 13));
  const del = d.products.deleteMany({ _id: { $gte: 19000 } });
  check("deleteMany", del.deletedCount === 1000);

  // Aggregation
  const agg = d.products.aggregate([
    { $match: { price: { $gt: 10 } } },
    { $group: { _id: "$sku", total: { $sum: { $multiply: ["$price", "$qty"] } }, n: { $sum: 1 } } },
    { $sort: { total: -1 } }, { $limit: 5 }]).toArray();
  check("aggregate $group/$sort", agg.length === 5 && agg[0].total >= agg[4].total);
  const facet = d.products.aggregate([{ $facet: {
    byMonth: [{ $group: { _id: { $month: "$created" }, n: { $sum: 1 } } }],
    lookup: [{ $limit: 3 }, { $lookup: { from: "products", localField: "sku", foreignField: "sku", as: "same" } }] } }]).toArray()[0];
  const sameSku = d.products.countDocuments({ sku: facet.lookup[0].sku });
  check("aggregate $facet/$lookup", facet.byMonth.length === 12 && facet.lookup[0].same.length === sameSku,
        [facet.byMonth.length, facet.lookup[0].same.length, sameSku]);

  // Text search
  const txt = d.products.countDocuments({ $text: { $search: "red shoe" } });
  check("text search", txt > 0, txt);

  // Server-side JavaScript (mozjs, incl. patched SIMD memchr paths)
  const jsWhere = d.products.find({ $where: "this.title.indexOf('red shoe') !== -1" }).itcount();
  const nativeCnt = d.products.countDocuments({ title: /red shoe/ });
  check("$where JS indexOf matches regex count", jsWhere === nativeCnt && jsWhere > 0, [jsWhere, nativeCnt]);
  const longStr = "x".repeat(100000) + "needle" + "y".repeat(50000);
  const fn = d.products.aggregate([{ $limit: 1 }, { $project: { _id: 0,
    pos: { $function: { body: "function(s){ return [s.indexOf('needle'), s.lastIndexOf('y'), s.split('needle').length, s.includes('zzz')]; }",
                         args: [longStr], lang: "js" } } } }]).toArray()[0].pos;
  check("$function long-string search", fn[0] === 100000 && fn[1] === 150005 && fn[2] === 2 && fn[3] === false, fn);

  // Compressors (snappy default, zlib, zstd)
  for (const c of ["snappy", "zlib", "zstd"]) {
    d.createCollection("comp_" + c, { storageEngine: { wiredTiger: { configString: "block_compressor=" + c } } });
    const big = []; for (let i = 0; i < 5000; i++) big.push({ i, s: "lorem ipsum dolor sit amet ".repeat(20) });
    d["comp_" + c].insertMany(big);
    check("compressor " + c, d["comp_" + c].countDocuments({}) === 5000);
  }

  // Validate
  const v = d.products.validate({ full: true });
  check("validate products", v.valid === true);
  d.adminCommand({ fsync: 1 });
} else {
  check("data persisted after restart", d.products.countDocuments({}) === 19000);
  check("indexes persisted", d.products.getIndexes().length === 4);
  check("zstd data persisted", d.comp_zstd.countDocuments({}) === 5000);
  check("validate after restart", d.products.validate({ full: true }).valid === true);
}

print(failures === 0 ? "ALL CHECKS PASSED (" + phase + ")" : failures + " CHECK(S) FAILED (" + phase + ")");
if (failures) quit(1);
