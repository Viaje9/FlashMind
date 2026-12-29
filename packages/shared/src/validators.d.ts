import type { ValidateFunction } from "ajv";
import type schema from "./generated/speaking.schema.json";
declare const validators: Record<
  keyof typeof schema.definitions,
  ValidateFunction
>;
export = validators;
