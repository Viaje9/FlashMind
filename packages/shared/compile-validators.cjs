// Workers 禁止執行期產生函式。建置時從同一份契約預先編譯，CLI 及後端共用。
const Ajv = require("ajv");
const addFormats = require("ajv-formats");
const standalone = require("ajv/dist/standalone").default;
const { writeFileSync } = require("node:fs");
const schema = require("./src/generated/speaking.schema.json");
const ajv = new Ajv({ allErrors: true, strict: true, code: { source: true } });
addFormats(ajv);
ajv.addSchema({ $id: "speaking", ...schema });
const refs = Object.fromEntries(
  Object.keys(schema.definitions).map((name) => [
    name,
    "speaking#/definitions/" + name,
  ]),
);
writeFileSync("dist/validators.js", standalone(ajv, refs));
