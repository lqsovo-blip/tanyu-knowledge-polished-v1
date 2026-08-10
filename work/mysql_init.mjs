import {
  closeMysqlPool,
  ensureMysqlSchema,
  loadMysqlConfig,
  mysqlStatus,
  upsertPlatforms,
} from "./mysql_db.mjs";

const platforms = [
  { platformId: "2605315603630915736", label: "天猫1", sortOrder: 1 },
  { platformId: "2605315603630915743", label: "天猫2", sortOrder: 2 },
  { platformId: "2605315603630915722", label: "抖音", sortOrder: 3 },
  { platformId: "2605315603630915729", label: "京东", sortOrder: 4 },
  { platformId: "1901419852011174006", label: "拼多多", sortOrder: 5 },
];

const config = await loadMysqlConfig();
console.log(`MySQL: ${config.user}@${config.host}:${config.port}/${config.database}`);
await ensureMysqlSchema();
await upsertPlatforms(platforms);
console.log(JSON.stringify(await mysqlStatus(), null, 2));
await closeMysqlPool();
