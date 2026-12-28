const OracleDB = require("oracledb");
const { executeDbQuery } = require("./dbConnection");
const { sendJsonResp, isMinChargeableWeightCol, parseNullablePositiveWeight } = require("./utils");

const MAX_PAGE_SIZE = 500;
const commonFreezedCol = ["UPDATED_ON", "ADDED_ON"];

const numericExpr = (col) => `TO_NUMBER(${col} DEFAULT NULL ON CONVERSION ERROR)`;

function normalizeColKey(key) {
  const upper = String(key || "").trim().toUpperCase();
  return upper === "COMPANYNAME" ? "COMPANY_NAME" : upper;
}

function parseFilters(rawFilters) {
  if (!rawFilters) return { items: [], error: null };
  if (Array.isArray(rawFilters)) return { items: rawFilters, error: null };
  try {
    const parsed = JSON.parse(rawFilters);
    if (!Array.isArray(parsed)) {
      return { items: [], error: "filters must be a JSON array" };
    }
    return { items: parsed, error: null };
  } catch (err) {
    return { items: [], error: "Invalid filters JSON" };
  }
}

function buildIdWhereClause(tableObj, rawId) {
  if (Array.isArray(tableObj.idCols) && tableObj.idCols.length === 2) {
    const idStr = String(rawId ?? "");
    const sepIdx = idStr.lastIndexOf("::");
    if (sepIdx === -1) {
      return { error: "Invalid composite row id" };
    }
    const [col1, col2] = tableObj.idCols;
    const val1 = idStr.slice(0, sepIdx);
    const val2 = idStr.slice(sepIdx + 2);
    if (!val1 || !val2) {
      return { error: "Invalid composite row id" };
    }
    return {
      where: `${col1} = :pk_0 AND ${col2} = :pk_1`,
      binds: { pk_0: val1, pk_1: val2 },
    };
  }
  return {
    where: `${tableObj.id} = :id`,
    binds: { id: rawId },
  };
}

function buildSelectParts(tableObj, queryParams = {}) {
  const alias = tableObj.alias || "t";
  const hasCompositeId = Array.isArray(tableObj.idCols) && tableObj.idCols.length === 2;
  const rowIdSelect = hasCompositeId
    ? `${alias}.${tableObj.idCols[0]} || '::' || ${alias}.${tableObj.idCols[1]} AS ${tableObj.id}, `
    : "";
  const selectClause = tableObj.joinCompany
    ? `SELECT ${rowIdSelect}${alias}.*, c.COMPANY_NAME`
    : `SELECT ${rowIdSelect}${alias}.*`;
  const fromClause = tableObj.joinCompany
    ? `FROM ${tableObj.name} ${alias} LEFT JOIN COMPANY_DATA_TABLE c ON ${alias}.COMPANY_ID = c.ID`
    : `FROM ${tableObj.name} ${alias}`;

  const options = {};
  const whereClauses = [];
  let bindIndex = 0;

  if (queryParams.filters && tableObj.filterableCols) {
    const { items, error } = parseFilters(queryParams.filters);
    if (error) return { error };
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const colKey = normalizeColKey(item.field);
      const colExpr = tableObj.filterableCols[colKey];
      if (!colExpr) continue;
      if (item.value === undefined || item.value === null) continue;
      const strVal = String(item.value).trim().toLowerCase();
      if (!strVal) continue;
      const bindName = `f_${bindIndex++}`;
      options[bindName] = `%${strVal}%`;
      whereClauses.push(`LOWER(TO_CHAR(${colExpr})) LIKE :${bindName}`);
    }
  }

  const whereClause = whereClauses.length ? `WHERE ${whereClauses.join(" AND ")}` : "";

  let orderByClause = "";
  const sortFieldKey = normalizeColKey(queryParams.sortField);
  const sortOrder = String(queryParams.sortOrder || "asc").toLowerCase() === "desc" ? "DESC" : "ASC";
  const sortMeta = tableObj.sortableCols && tableObj.sortableCols[sortFieldKey];
  if (sortMeta) {
    const sortExpr =
      sortMeta.type === "numericString" || sortMeta.type === "dateMs"
        ? numericExpr(sortMeta.expr)
        : sortMeta.type === "string"
        ? `LOWER(${sortMeta.expr})`
        : sortMeta.expr;
    orderByClause = `ORDER BY ${sortExpr} ${sortOrder} NULLS LAST`;
    if (hasCompositeId) {
      const tieBreakers = tableObj.idCols
        .map((col) => `${alias}.${col}`)
        .filter((expr) => expr !== sortMeta.expr)
        .map((expr) => `${expr} DESC`);
      if (tieBreakers.length) {
        orderByClause += `, ${tieBreakers.join(", ")}`;
      }
    } else {
      const tieBreaker = `${alias}.${tableObj.id} DESC`;
      if (sortMeta.expr !== `${alias}.${tableObj.id}`) {
        orderByClause += `, ${tieBreaker}`;
      }
    }
  } else if (tableObj.defaultOrderBy) {
    orderByClause = `ORDER BY ${tableObj.defaultOrderBy}`;
  }

  return { selectClause, fromClause, whereClause, orderByClause, options };
}

// Function to read data from Oracle DB with filter, sort, and pagination
async function readDataWithPagination(res, queryParams = {}, tableObj) {
  const { id, hiddenCols, freezedCols, filterableCols } = tableObj;
  try {
    const parts = buildSelectParts(tableObj, queryParams);
    if (parts.error) {
      sendJsonResp(res, { status: "INVALID_FILTERS", msg: parts.error }, 400);
      return;
    }

    const { selectClause, fromClause, whereClause, orderByClause, options } = parts;
    const countOptions = { ...options };

    let query = `
      ${selectClause}
      ${fromClause}
      ${whereClause}
      ${orderByClause}
    `;

    const hasPageSize = queryParams.pageSize !== undefined && queryParams.pageSize !== "";
    if (hasPageSize) {
      const parsedPageSize = parseInt(queryParams.pageSize, 10);
      const parsedPage = parseInt(queryParams.page, 10);
      if (!Number.isFinite(parsedPageSize) || parsedPageSize <= 0) {
        sendJsonResp(res, { status: "INVALID_PAGINATION", msg: "pageSize must be a positive integer" }, 400);
        return;
      }
      const pageSize = Math.min(parsedPageSize, MAX_PAGE_SIZE);
      const page = Number.isFinite(parsedPage) && parsedPage >= 0 ? parsedPage : 0;
      query += " OFFSET :offset ROWS FETCH NEXT :pageSize ROWS ONLY";
      options.offset = page * pageSize;
      options.pageSize = pageSize;
    }

    const totalCountQuery = `SELECT COUNT(*) AS total_count ${fromClause} ${whereClause}`;
    const result = await executeDbQuery(
      { query, options, format: { outFormat: OracleDB.OUT_FORMAT_OBJECT } },
      res
    );
    if (!result) return;
    const totalCountRes = await executeDbQuery({ query: totalCountQuery, options: countOptions }, res);
    if (!totalCountRes) return;

    return {
      rows: result.rows,
      totalCount: totalCountRes?.rows?.[0]?.[0] || 0,
      id,
      hiddenCols,
      freezedCols,
      filterableCols: filterableCols ? Object.keys(filterableCols) : [],
    };
  } catch (err) {
    sendJsonResp(res, { status: "DB_ERROR", err }, 400);
    console.error("Error reading data:", err);
  }
}

// Function to update Oracle DB based on dynamic params
async function updateData(res, body, tableObj) {
  const { name: tableName, id: idColName, numFields, freezedCols = [] } = tableObj;
  try {
    const idWhere = buildIdWhereClause(tableObj, body.id);
    if (idWhere.error) {
      sendJsonResp(res, { status: "INVALID_ID", msg: idWhere.error }, 400);
      return;
    }

    const updateClauses = [];
    const options = { ...idWhere.binds };
    const params = body.updateData || {};
    for (const key of Object.keys(params)) {
      const upperKey = key.toUpperCase();
      if (upperKey === String(idColName).toUpperCase() || freezedCols.includes(upperKey)) {
        continue;
      }
      if (isMinChargeableWeightCol(key)) {
        const parsedWeight = parseNullablePositiveWeight(params[key]);
        if (Number.isNaN(parsedWeight)) {
          sendJsonResp(res, { status: "FAILURE", msg: `Invalid ${key} value: must be a positive number or empty` }, 206);
          return;
        }
        updateClauses.push(`${key} = :${key}`);
        options[key] = parsedWeight;
      } else if (
        params[key] !== undefined &&
        params[key] !== null &&
        (typeof params[key] !== "string" || params[key].trim() !== "")
      ) {
        updateClauses.push(`${key} = :${key}`);
        if (numFields.includes(upperKey)) {
          if (upperKey === "LAST_NUM") {
            const parsedNum = Number(String(params[key]).trim());
            if (!Number.isInteger(parsedNum) || parsedNum < 0) {
              sendJsonResp(res, { status: "FAILURE", msg: "LAST_NUM must be a non-negative integer" }, 400);
              return;
            }
            options[key] = parsedNum;
          } else {
            options[key] = parseInt(params[key], 10);
          }
        } else {
          options[key] = params[key];
        }
      }
    }
    if (!updateClauses.length) {
      console.error("No parameters provided to update");
      sendJsonResp(res, { status: "DB_ERROR", msg: "No parameters provided to update" }, 400);
      return;
    }

    const query = `
      UPDATE ${tableName}
      SET ${updateClauses.join(", ")}
      WHERE ${idWhere.where}
    `;

    const result = await executeDbQuery({ query, options }, res);
    return result?.rowsAffected;
  } catch (err) {
    sendJsonResp(res, { status: "DB_ERROR", err }, 400);
    console.error("Error updating data:", err);
  }
}

async function deleteData(res, body, tableObj) {
  const { name: tableName } = tableObj;
  const idWhere = buildIdWhereClause(tableObj, body.id);
  if (idWhere.error) {
    sendJsonResp(res, { status: "INVALID_ID", msg: idWhere.error }, 400);
    return;
  }
  const options = { ...idWhere.binds };
  try {
    const query = `
      DELETE FROM ${tableName}
      WHERE ${idWhere.where}
    `;
    const result = await executeDbQuery({ query, options }, res);
    return result?.rowsAffected;
  } catch (err) {
    sendJsonResp(res, { status: "DB_ERROR", err }, 400);
    console.error("Error updating data:", err);
  }
}

const tableNameMap = {
  docketDetails: {
    name: "DOCKET_DETAIL_TABLE",
    alias: "t",
    joinCompany: true,
    id: "DOCKET_NUM",
    hiddenCols: [],
    freezedCols: [...commonFreezedCol, "DOCKET_DATE", "COMPANY_NAME"],
    numFields: ["DOCKET_DISCOUNT", "COMPANY_ID"],
    defaultOrderBy: `${numericExpr("t.DOCKET_DATE")} DESC NULLS LAST, t.DOCKET_NUM DESC`,
    filterableCols: {
      DOCKET_NUM: "t.DOCKET_NUM",
      COMPANY_ID: "t.COMPANY_ID",
      COMPANY_NAME: "c.COMPANY_NAME",
    },
    sortableCols: {
      DOCKET_NUM: { expr: "t.DOCKET_NUM", type: "string" },
      COMPANY_ID: { expr: "t.COMPANY_ID", type: "number" },
      COMPANY_NAME: { expr: "c.COMPANY_NAME", type: "string" },
      DESTINATION: { expr: "t.DESTINATION", type: "string" },
      DOCKET_DATE: { expr: "t.DOCKET_DATE", type: "dateMs" },
      AMOUNT: { expr: "t.AMOUNT", type: "numericString" },
      WEIGHT: { expr: "t.WEIGHT", type: "numericString" },
      DOCKET_MODE: { expr: "t.DOCKET_MODE", type: "string" },
      DESTINATION_CATEGORY: { expr: "t.DESTINATION_CATEGORY", type: "string" },
      DOCKET_DISCOUNT: { expr: "t.DOCKET_DISCOUNT", type: "number" },
      UPDATED_ON: { expr: "t.UPDATED_ON", type: "string" },
      ADDED_ON: { expr: "t.ADDED_ON", type: "string" },
      ADDED_BY: { expr: "t.ADDED_BY", type: "string" },
    },
  },
  companyData: {
    name: "COMPANY_DATA_TABLE",
    alias: "t",
    joinCompany: false,
    id: "ID",
    hiddenCols: [],
    freezedCols: [...commonFreezedCol],
    numFields: ["ID"],
    defaultOrderBy: "t.ID DESC",
    filterableCols: {
      COMPANY_NAME: "t.COMPANY_NAME",
      COMPANY_ADDRESS: "t.COMPANY_ADDRESS",
      COMPANY_GST: "t.COMPANY_GST",
    },
    sortableCols: {
      ID: { expr: "t.ID", type: "number" },
      COMPANY_NAME: { expr: "t.COMPANY_NAME", type: "string" },
      COMPANY_ADDRESS: { expr: "t.COMPANY_ADDRESS", type: "string" },
      COMPANY_GST: { expr: "t.COMPANY_GST", type: "string" },
      ADDED_ON: { expr: "t.ADDED_ON", type: "string" },
      UPDATED_ON: { expr: "t.UPDATED_ON", type: "string" },
    },
  },
  invoice: {
    name: "INVOICE_TABLE",
    alias: "t",
    joinCompany: true,
    id: "ID",
    hiddenCols: [],
    freezedCols: [...commonFreezedCol, "COMPANY_NAME", "ORG_KEY", "YEAR_KEY", "INVOICE_SEQ_NUM", "INVOICE_NO"],
    numFields: ["ID", "COMPANY_ID", "INVOICE_SEQ_NUM"],
    defaultOrderBy: "t.ID DESC",
    filterableCols: {
      COMPANY_NAME: "c.COMPANY_NAME",
      ID: "t.ID",
    },
    sortableCols: {
      ID: { expr: "t.ID", type: "number" },
      COMPANY_ID: { expr: "t.COMPANY_ID", type: "number" },
      COMPANY_NAME: { expr: "c.COMPANY_NAME", type: "string" },
      ORG_KEY: { expr: "t.ORG_KEY", type: "string" },
      YEAR_KEY: { expr: "t.YEAR_KEY", type: "string" },
      INVOICE_SEQ_NUM: { expr: "t.INVOICE_SEQ_NUM", type: "number" },
      INVOICE_NO: { expr: "t.INVOICE_NO", type: "string" },
      FOR_MONTH: { expr: "t.FOR_MONTH", type: "string" },
      CREATED_ON: { expr: "t.CREATED_ON", type: "string" },
    },
  },
  invoiceCounters: {
    name: "INVOICE_COUNTERS",
    alias: "t",
    joinCompany: false,
    id: "ROW_ID",
    idCols: ["ORG_KEY", "YEAR_KEY"],
    hiddenCols: ["ROW_ID"],
    freezedCols: ["ORG_KEY", "YEAR_KEY"],
    numFields: ["LAST_NUM"],
    defaultOrderBy: "t.ORG_KEY ASC, t.YEAR_KEY DESC",
    filterableCols: {
      ORG_KEY: "t.ORG_KEY",
      PREFIX: "t.PREFIX",
      YEAR_KEY: "t.YEAR_KEY",
    },
    sortableCols: {
      ORG_KEY: { expr: "t.ORG_KEY", type: "string" },
      PREFIX: { expr: "t.PREFIX", type: "string" },
      YEAR_KEY: { expr: "t.YEAR_KEY", type: "string" },
      LAST_NUM: { expr: "t.LAST_NUM", type: "number" },
    },
  },
  rateList: {
    name: "RATE_LIST_TABLE",
    alias: "t",
    joinCompany: true,
    id: "ID",
    hiddenCols: [],
    freezedCols: [...commonFreezedCol, "COMPANY_NAME"],
    numFields: ["ID", "COMPANY_ID", "MIN_CHARGEABLE_WEIGHT_SUR", "MIN_CHARGEABLE_WEIGHT_AIR"],
    defaultOrderBy: "t.ID DESC",
    filterableCols: {
      COMPANY_NAME: "c.COMPANY_NAME",
      DESTINATION: "t.DESTINATION",
    },
    sortableCols: {
      ID: { expr: "t.ID", type: "number" },
      COMPANY_ID: { expr: "t.COMPANY_ID", type: "number" },
      COMPANY_NAME: { expr: "c.COMPANY_NAME", type: "string" },
      DESTINATION: { expr: "t.DESTINATION", type: "string" },
      UPTO250GMS: { expr: "t.UPTO250GMS", type: "numericString" },
      UPTO500GMS: { expr: "t.UPTO500GMS", type: "numericString" },
      UPTO1KG: { expr: "t.UPTO1KG", type: "numericString" },
      ABOVE1KGSUR: { expr: "t.ABOVE1KGSUR", type: "numericString" },
      ABOVE1KGAIR: { expr: "t.ABOVE1KGAIR", type: "numericString" },
      MIN_CHARGEABLE_WEIGHT_SUR: { expr: "t.MIN_CHARGEABLE_WEIGHT_SUR", type: "number" },
      MIN_CHARGEABLE_WEIGHT_AIR: { expr: "t.MIN_CHARGEABLE_WEIGHT_AIR", type: "number" },
      UPDATED_ON: { expr: "t.UPDATED_ON", type: "string" },
      ADDED_ON: { expr: "t.ADDED_ON", type: "string" },
    },
  },
  userTable: {
    name: "USER_TABLE",
    alias: "t",
    joinCompany: false,
    id: "ID",
    hiddenCols: [],
    freezedCols: [...commonFreezedCol],
    numFields: ["ID", "PIN"],
  },
};

async function handleTableData(req, res) {
  const { method, query, body } = req;
  if (method === "GET") {
    const tableObj = tableNameMap[query.type];
    if (!tableObj) {
      sendJsonResp(res, { status: "INVALID_TABLE", msg: "Invalid table type" }, 400);
      return;
    }
    const result = await readDataWithPagination(res, query, tableObj);
    if (result) {
      sendJsonResp(res, result, 200);
    }
  } else if (method === "PUT") {
    const tableObj = tableNameMap[body.type];
    if (!tableObj) {
      sendJsonResp(res, { status: "INVALID_TABLE", msg: "Invalid table type" }, 400);
      return;
    }
    const result = await updateData(res, body, tableObj);
    if (result) {
      sendJsonResp(res, result, 200);
    }
  } else if (method === "DELETE") {
    const tableObj = tableNameMap[body.type];
    if (!tableObj) {
      sendJsonResp(res, { status: "INVALID_TABLE", msg: "Invalid table type" }, 400);
      return;
    }
    const result = await deleteData(res, body, tableObj);
    if (result) {
      sendJsonResp(res, result, 200);
    }
  }
}

async function handleExecuteDbQuery(req, res) {
  const { body } = req;
  try {
    const result = await executeDbQuery(
      { query: body.queryText.trim(), options: {}, format: { outFormat: OracleDB.OUT_FORMAT_OBJECT } },
      res
    );
    if (result) {
      sendJsonResp(res, result, 200);
    } else {
      sendJsonResp(res, { status: "DB_ERROR", err }, 400);
    }
  } catch (err) {
    sendJsonResp(res, { status: "DB_ERROR", err }, 400);
    console.error("Error executing query:", err);
  }
}

module.exports = {
  handleTableData,
  handleExecuteDbQuery,
  buildSelectParts,
  tableNameMap,
};
