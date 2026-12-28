const oracledb = require("oracledb");
const {
  sendJsonResp,
  handleErr,
  getDestinationCategory,
  getTimestamp,
  convertDbDataToJson,
  getAmountBasedOnCategory,
  getDefaultMinChargeableWeight,
  isMinChargeableWeightCol,
  parseNullablePositiveWeight,
  cipher,
  decipher,
} = require("./utils");
const { executeDbQuery, getQueryValueString } = require("./dbConnection");
const {
  handleInsertQueryResp,
  handleSelectQueryResp,
  handleAddCompanyResp,
  handleGetInvoiceDataResp,
  insertInRateList,
  updateAmountInDocket,
} = require("./dbRespHelper");
const { getKeysString, tableColumns } = require("./tableStructures");

async function saveContactData(req, res) {
  const body = req.body;
  const values = getQueryValueString(body);
  const query = `INSERT INTO ADMIN.CONTACT_US_TABLE (${Object.keys(body).join(", ")}) VALUES (${values})`;
  const result = await executeDbQuery(query, res);
  result && handleInsertQueryResp(query, result, res);
}

async function getContactQueries(req, res) {
  const query = `select * from contact_us_table ORDER BY query_date desc`;
  const result = await executeDbQuery(query, res);
  result && handleSelectQueryResp(query, result, res);
}

function getTestData(req, res) {
  try {
    sendJsonResp(res, { status: "SUCCESS", desc: "You are authorized now" }, 200);
    return;
  } catch (err) {
    handleErr(err, res);
  }
}

async function saveNewPartyData(req, res) {
  const { formData, rateList } = req.body;
  const values = getQueryValueString(formData);
  const insertCompanyQuery = `INSERT INTO ADMIN.COMPANY_DATA_TABLE (${getKeysString("company", formData)}) 
  VALUES (${values}) returning id INTO :new_company_id`;
  const options = { new_company_id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } };
  const result = await executeDbQuery({ query: insertCompanyQuery, options }, res);
  result && handleAddCompanyResp(insertCompanyQuery, result, res, formData, rateList);
}

async function saveDocketData(req, res) {
  const { formData } = req.body;
  let isError = false;
  let query = "INSERT ALL ";
  let docketNumStr = "";
  for (const obj of formData) {
    const ratesObj = {};
    if (!obj.amount && obj.company_id) {
      const rateListQuery = `select * from RATE_LIST_TABLE WHERE COMPANY_ID=${obj.company_id}`;
      const rateListResult = await executeDbQuery(rateListQuery, res);
      const ratesList = convertDbDataToJson(rateListResult) || [];
      ratesList.forEach((item) => (ratesObj[item.destination] = item));
    }
    let valString = "";
    let dest_cat = "";
    if (["docket_num", "destination"].includes(obj.key) && !obj.val) {
      handleErr({ msg: obj.key + "field is Required" }, res);
    }
    const keysString = `${getKeysString("docket", obj)}, DESTINATION_CATEGORY, AMOUNT, ADDED_BY`;
    Object.entries(obj).forEach(([key, val]) => {
      if (["docket_num", "destination"].includes(key) && !val) {
        handleErr({ msg: key + " field is Required" }, res, 206);
        isError = true;
      }
      if (key === "destination") dest_cat = getDestinationCategory(val);
      if (valString) valString += ",";
      valString += key === "docket_date" ? `'${getTimestamp(val)}'` : `'${val}'`;
    });
    let amount = obj.amount;
    if (Object.keys(ratesObj).length)
      amount = getAmountBasedOnCategory(ratesObj, dest_cat, obj.weight, obj.docket_mode, obj.docket_discount);
    valString += `,'${dest_cat}','${amount}','${req.user?.user?.email || "unknown"}'`;
    query += `INTO ADMIN.DOCKET_DETAIL_TABLE (${keysString}) VALUES (${valString}) `;
    if (docketNumStr) docketNumStr += ", ";
    docketNumStr += `'${obj.docket_num}'`;
  }
  if (isError) return;
  query += "SELECT null FROM dual";
  const result = await executeDbQuery(query, res);
  if (result) {
    if (result === "DUPLICATE_ENTRY") {
      const selectQuery = `SELECT docket_num from DOCKET_DETAIL_TABLE where docket_num in (${docketNumStr})`;
      let duplicateDocket = await executeDbQuery(selectQuery, res);
      if (duplicateDocket) duplicateDocket = convertDbDataToJson(duplicateDocket);
      let str = "";
      duplicateDocket.forEach((item) => {
        if (str) str += " | ";
        str += item.docket_num;
      });
      handleErr({ msg: "Duplicate  entries:=> " + str }, res, 203);
    } else handleInsertQueryResp(query, result, res);
  }
}

async function getCompanyNames(req, res) {
  const query = `select * from COMPANY_DATA_TABLE ORDER BY COMPANY_NAME desc`;
  const result = await executeDbQuery(query, res);
  result && handleSelectQueryResp(query, result, res);
}

async function getDockets(req, res) {
  const query = `SELECT
 Docket_Num,company_ID,company_name,Docket_date,amount,weight,destination,destination_category,docket_mode,docket_discount,
 docket_detail_table.added_on, docket_detail_table.updated_on, docket_detail_table.added_by
FROM
 docket_detail_table
INNER JOIN company_data_table ON docket_detail_table.company_id=company_data_table.id`;
  const result = await executeDbQuery(query, res);
  result && handleSelectQueryResp(query, result, res);
}

const DEFAULT_ORG_KEY = "the_cyberintel";

function normalizeOrgKey(rawOrgKey) {
  const key = String(rawOrgKey || "").trim();
  return key || DEFAULT_ORG_KEY;
}

function normalizeYearKey(rawYearKey) {
  const trimmed = String(rawYearKey || "").trim();
  if (/^\d{4}$/.test(trimmed)) return trimmed.slice(2);
  if (/^\d{2}$/.test(trimmed)) return trimmed;
  return new Date().getFullYear().toString().slice(2);
}

function formatInvoiceNo(prefix, yearKey, seqNum) {
  return `${prefix}${yearKey}${String(seqNum).padStart(4, "0")}`;
}

async function getDataForInvoice(req, res) {
  const queryParam = req.query;
  const formData = { ...(queryParam.formData || {}) };
  const orgKey = normalizeOrgKey(formData.org_key);
  formData.org_key = orgKey;
  let existingInvoiceRow = null;

  if (queryParam.isInvoiceNumber === "true") {
    const rawInvoiceNum = String(formData.invoice_num || "").trim();
    if (!rawInvoiceNum) {
      handleErr({ msg: "Invoice number is required." }, res, 400);
      return;
    }

    let invoiceQuery;
    let invoiceBinds;
    if (/^\d+$/.test(rawInvoiceNum)) {
      const seqNum = Number(rawInvoiceNum);
      if (formData.year_key) {
        const yearKey = normalizeYearKey(formData.year_key);
        invoiceQuery = `select * from INVOICE_TABLE
          where NVL(ORG_KEY, 'the_cyberintel') = :org_key
            and YEAR_KEY = :year_key
            and NVL(INVOICE_SEQ_NUM, ID) = :seq_num`;
        invoiceBinds = { org_key: orgKey, year_key: yearKey, seq_num: seqNum };
      } else {
        invoiceQuery = `select * from INVOICE_TABLE
          where NVL(ORG_KEY, 'the_cyberintel') = :org_key
            and NVL(INVOICE_SEQ_NUM, ID) = :seq_num
          order by YEAR_KEY desc nulls last, ID desc`;
        invoiceBinds = { org_key: orgKey, seq_num: seqNum };
      }
    } else {
      invoiceQuery = `select * from INVOICE_TABLE
        where NVL(ORG_KEY, 'the_cyberintel') = :org_key
          and UPPER(INVOICE_NO) = :invoice_no`;
      invoiceBinds = { org_key: orgKey, invoice_no: rawInvoiceNum.toUpperCase() };
    }

    const invoiceResult = await executeDbQuery({ query: invoiceQuery, options: invoiceBinds }, res);
    if (!invoiceResult) return;
    const jsonInvoiceRes = convertDbDataToJson(invoiceResult);
    if (!jsonInvoiceRes.length) {
      handleErr({ msg: "Invoice not found for selected org and year." }, res, 404);
      return;
    }
    existingInvoiceRow = jsonInvoiceRes[0];
    const [fromDate, toDate] = existingInvoiceRow.for_month.split(" - ");
    formData.from_month = fromDate;
    formData.to_month = toDate;
    formData.company_id = existingInvoiceRow.company_id;
    formData.org_key = existingInvoiceRow.org_key || orgKey;
  }

  const startDate = new Date(new Date(formData.from_month).setHours(0, 0, 0, 0));
  const temp = new Date(new Date(formData.to_month).setHours(23, 59, 59, 0));
  const endDate =
    formData.to_month.split("-").length === 3 ? temp : new Date(temp.getFullYear(), temp.getMonth() + 1, 0);
  const query = `select Docket_Num,Docket_date,amount,weight,destination,destination_category,docket_mode,docket_discount from DOCKET_DETAIL_TABLE WHERE
    (docket_date BETWEEN :start_ts AND :end_ts)
      AND (COMPANY_ID = :company_id) ORDER BY docket_date`;
  const result = await executeDbQuery(
    {
      query,
      options: {
        start_ts: String(startDate.getTime()),
        end_ts: String(endDate.getTime()),
        company_id: Number(formData.company_id),
      },
    },
    res
  );
  result &&
    handleGetInvoiceDataResp(
      query,
      result,
      res,
      {
        ...formData,
        from: startDate.toDateString(),
        to: endDate.toDateString(),
      },
      existingInvoiceRow
    );
}

async function getDataToUpadate(req, res) {
  const queryParam = req.query;
  const tableName = queryParam.type === "getdocket" ? "DOCKET_DETAIL_TABLE" : "RATE_LIST_TABLE";
  const key = Object.keys(queryParam)[1];
  const query = `select * from ${tableName} where ${key} = '${queryParam[key]}'`;
  const result = await executeDbQuery(query, res);
  let companyDetails = null;
  if (queryParam.type === "getparty") {
    const companyQuery = `select * from COMPANY_DATA_TABLE where id = ${queryParam.company_id}`;
    companyDetails = await executeDbQuery(companyQuery, res);
    companyDetails = convertDbDataToJson(companyDetails);
    if (result) {
      const list = convertDbDataToJson(result).map((item) => ({
        ...item,
        default_min_chargeable_weight_sur: getDefaultMinChargeableWeight(item.destination, "Surface"),
        default_min_chargeable_weight_air: getDefaultMinChargeableWeight(item.destination, "Air"),
      }));
      sendJsonResp(res, { status: "SUCCESS", desc: "", list, companyDetails }, 200);
    }
    return;
  }
  result && handleSelectQueryResp(query, result, res, { companyDetails });
}

async function updateDocketData(req, res) {
  const { formData, listToUpdate } = req.body;
  let isError = false;
  let query = "UPDATE DOCKET_DETAIL_TABLE SET ";
  let updateString = "",
    dest_cat = "";
  const ratesObj = {};
  if (!listToUpdate[0].amount && listToUpdate[0].company_id) {
    const rateListQuery = `select * from RATE_LIST_TABLE WHERE COMPANY_ID=${listToUpdate[0].company_id}`;
    const rateListResult = await executeDbQuery(rateListQuery, res);
    const ratesList = convertDbDataToJson(rateListResult) || [];
    ratesList.forEach((item) => (ratesObj[item.destination] = item));
  }
  Object.entries(listToUpdate[0]).forEach(([key, val]) => {
    if (!tableColumns.docket.includes(key.toLowerCase()) || key.toLowerCase() === "amount") return;
    if (["docket_num", "destination"].includes(key) && !val) {
      handleErr({ msg: key + " field is Required" }, res, 206);
      isError = true;
    }
    if (key === "destination") dest_cat = getDestinationCategory(val);
    if (updateString) updateString += ",";
    updateString += `${key} = '${key === "docket_date" ? getTimestamp(val) : val}'`;
  });
  if (isError) return;
  let amount = listToUpdate[0].amount;
  if (Object.keys(ratesObj).length)
    amount = getAmountBasedOnCategory(
      ratesObj,
      dest_cat,
      listToUpdate[0].weight,
      listToUpdate[0].docket_mode,
      listToUpdate[0].docket_discount,
    );
  query += `${updateString}, DESTINATION_CATEGORY = '${dest_cat}', AMOUNT = '${amount}'  WHERE docket_num = '${formData.docket_num}'`;
  const result = await executeDbQuery(query, res);
  result && handleInsertQueryResp(query, result, res);
}

async function updateRateList(req, res) {
  const { formData, listToUpdate, fetchedListLen, companyDetails, extraFormFields } = req.body;
  let result = [];
  let isError = false;
  for (let obj of listToUpdate.slice(0, fetchedListLen)) {
    let query = "UPDATE RATE_LIST_TABLE SET ";
    let updateString = "";
    for (const [key, val] of Object.entries(obj)) {
      if (!tableColumns.rateList.includes(key.toLowerCase())) continue;
      if (updateString) updateString += ",";
      if (isMinChargeableWeightCol(key)) {
        const parsedWeight = parseNullablePositiveWeight(val);
        if (Number.isNaN(parsedWeight)) {
          handleErr({ msg: `Invalid ${key} value: must be a positive number or empty` }, res, 206);
          return;
        }
        updateString += `${key} = ${parsedWeight === null ? "NULL" : parsedWeight}`;
      } else {
        updateString += `${key} = '${key === "docket_date" ? getTimestamp(val) : val}'`;
      }
    }
    if (!updateString) continue;
    query += `${updateString} WHERE company_id = '${formData.company_id}' and destination = '${obj.destination}'`;
    const queryResult = await executeDbQuery(query, res);
    result.push(queryResult);
  }
  if (result.length === fetchedListLen && listToUpdate.length > fetchedListLen) {
    const rateListResult = await insertInRateList(
      listToUpdate.slice(fetchedListLen),
      formData.company_id,
      formData.company_name,
      res,
    );
    if (!rateListResult) isError = true;
  }
  if (companyDetails) {
    let query = "UPDATE COMPANY_DATA_TABLE SET ";
    let updateString = "";
    Object.entries(companyDetails).forEach(([key, val]) => {
      if (key === "id") return;
      if (updateString) updateString += ",";
      updateString += `${key} = '${val}'`;
    });
    query += `${updateString} WHERE id = '${companyDetails.id}'`;
    const queryResult = await executeDbQuery(query, res);
    if (!queryResult) isError = true;
  }
  if (!isError && extraFormFields.reflect_changes_in_docket) {
    const amountUpdateRes = await updateAmountInDocket(companyDetails, extraFormFields, listToUpdate, res);
    if (!amountUpdateRes) {
      handleErr({ msg: "Rates updated but updation in amount for docket failed" }, res, 206);
      return;
    }
  }
  !isError && handleInsertQueryResp("MULTIPLE INSERT IN RATE TABEL", {}, res);
}

async function getNextOrgYearCounter(connection, orgKey, yearKey) {
  const updateResult = await connection.execute(
    `UPDATE ADMIN.INVOICE_COUNTERS
       SET LAST_NUM = LAST_NUM + 1
     WHERE ORG_KEY = :org_key AND YEAR_KEY = :year_key
     RETURNING PREFIX, LAST_NUM INTO :prefix, :next_num`,
    {
      org_key: orgKey,
      year_key: yearKey,
      prefix: { type: oracledb.STRING, maxSize: 20, dir: oracledb.BIND_OUT },
      next_num: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
    },
    { autoCommit: false }
  );

  if (updateResult.rowsAffected > 0) {
    return {
      prefix: updateResult.outBinds.prefix[0],
      seqNum: updateResult.outBinds.next_num[0],
    };
  }

  // Auto-initialize the counter row for a new calendar year using the org's configured prefix.
  const prefixLookup = await connection.execute(
    `SELECT PREFIX FROM ADMIN.INVOICE_COUNTERS
      WHERE ORG_KEY = :org_key
      ORDER BY YEAR_KEY DESC
      FETCH FIRST 1 ROWS ONLY`,
    { org_key: orgKey },
    { autoCommit: false }
  );

  const prefix = prefixLookup.rows?.length && prefixLookup.rows[0][0] ? prefixLookup.rows[0][0] : null;

  if (!prefix) {
    const err = new Error(`Unknown billing org: ${orgKey}`);
    err.statusCode = 400;
    throw err;
  }

  try {
    await connection.execute(
      `INSERT INTO ADMIN.INVOICE_COUNTERS (ORG_KEY, PREFIX, YEAR_KEY, LAST_NUM)
       VALUES (:org_key, :prefix, :year_key, 1)`,
      { org_key: orgKey, prefix, year_key: yearKey },
      { autoCommit: false }
    );
    return { prefix, seqNum: 1 };
  } catch (err) {
    // Another request inserted the same (ORG_KEY, YEAR_KEY) row concurrently — retry UPDATE.
    if (err && err.errorNum === 1) {
      const retryResult = await connection.execute(
        `UPDATE ADMIN.INVOICE_COUNTERS
           SET LAST_NUM = LAST_NUM + 1
         WHERE ORG_KEY = :org_key AND YEAR_KEY = :year_key
         RETURNING PREFIX, LAST_NUM INTO :prefix, :next_num`,
        {
          org_key: orgKey,
          year_key: yearKey,
          prefix: { type: oracledb.STRING, maxSize: 20, dir: oracledb.BIND_OUT },
          next_num: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
        },
        { autoCommit: false }
      );
      return {
        prefix: retryResult.outBinds.prefix[0],
        seqNum: retryResult.outBinds.next_num[0],
      };
    }
    throw err;
  }
}

async function getInvoiceOrgs(req, res) {
  const query = `SELECT c.ORG_KEY, c.PREFIX
    FROM ADMIN.INVOICE_COUNTERS c
    WHERE c.YEAR_KEY = (
      SELECT MAX(c2.YEAR_KEY)
      FROM ADMIN.INVOICE_COUNTERS c2
      WHERE c2.ORG_KEY = c.ORG_KEY
    )
    ORDER BY c.ORG_KEY`;
  const result = await executeDbQuery(query, res);
  result && handleSelectQueryResp(query, result, res);
}

async function getInvoiceNum(req, res) {
  const queryParam = req.query;
  const companyId = Number(queryParam.company_id);
  const forMonth = `${queryParam.from_month} - ${queryParam.to_month}`;
  const orgKey = normalizeOrgKey(queryParam.org_key);
  const yearKey = new Date().getFullYear().toString().slice(2);

  if (!Number.isInteger(companyId) || companyId <= 0 || !queryParam.from_month || !queryParam.to_month) {
    handleErr({ msg: "company_id, from_month and to_month are required." }, res, 400);
    return;
  }

  let connection;
  try {
    connection = await oracledb.getConnection("adminPool");

    // Return existing invoice for the same (company, period, org) without consuming a new sequence number.
    const existingResult = await connection.execute(
      `SELECT id, created_on, org_key, year_key, invoice_seq_num, invoice_no
         FROM ADMIN.INVOICE_TABLE
        WHERE COMPANY_ID = :company_id
          AND FOR_MONTH = :for_month
          AND NVL(ORG_KEY, 'the_cyberintel') = :org_key`,
      { company_id: companyId, for_month: forMonth, org_key: orgKey },
      { autoCommit: false }
    );
    const existingRows = convertDbDataToJson(existingResult) || [];
    if (existingRows.length) {
      const inv = existingRows[0];
      const rawCreatedOn = inv.created_on && inv.created_on !== "-" ? String(inv.created_on) : "";
      const invoiceDate = rawCreatedOn ? new Date(rawCreatedOn.split(", ").splice(0, 3).join(", ")) : null;
      await connection.commit();
      sendJsonResp(
        res,
        {
          invoice_number: inv.invoice_seq_num ?? inv.id,
          invoice_no: inv.invoice_no || "",
          org_key: inv.org_key || orgKey,
          year_key: inv.year_key || yearKey,
          ...(invoiceDate && !Number.isNaN(invoiceDate.getTime())
            ? {
                invoice_date: invoiceDate.toDateString(),
                due_date: new Date(invoiceDate.getTime() + 10 * 24 * 60 * 60 * 1000).toDateString(),
              }
            : {}),
        },
        200
      );
      return;
    }

    const { prefix, seqNum } = await getNextOrgYearCounter(connection, orgKey, yearKey);
    const invoiceNo = formatInvoiceNo(prefix, yearKey, seqNum);

    const insertResult = await connection.execute(
      `INSERT INTO ADMIN.INVOICE_TABLE (ID, COMPANY_ID, FOR_MONTH, ORG_KEY, YEAR_KEY, INVOICE_SEQ_NUM, INVOICE_NO)
       VALUES (ADMIN.INVOICE_ID_SEQ.NEXTVAL, :company_id, :for_month, :org_key, :year_key, :invoice_seq_num, :invoice_no)
       RETURNING created_on INTO :created_on`,
      {
        company_id: companyId,
        for_month: forMonth,
        org_key: orgKey,
        year_key: yearKey,
        invoice_seq_num: seqNum,
        invoice_no: invoiceNo,
        created_on: { type: oracledb.STRING, maxSize: 40, dir: oracledb.BIND_OUT },
      },
      { autoCommit: false }
    );

    await connection.commit();

    const rawCreatedOn = insertResult.outBinds?.created_on?.[0];
    const parsedCreatedOn =
      rawCreatedOn && rawCreatedOn !== "-" ? new Date(String(rawCreatedOn).split(", ").splice(0, 3).join(", ")) : null;
    const invoiceDate = parsedCreatedOn && !Number.isNaN(parsedCreatedOn.getTime()) ? parsedCreatedOn : new Date();

    sendJsonResp(
      res,
      {
        invoice_number: seqNum,
        invoice_no: invoiceNo,
        prefix,
        org_key: orgKey,
        year_key: yearKey,
        invoice_date: invoiceDate.toDateString(),
        due_date: new Date(invoiceDate.getTime() + 10 * 24 * 60 * 60 * 1000).toDateString(),
      },
      200
    );
  } catch (err) {
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackErr) {
        console.error("INVOICE_ROLLBACK_ERROR", rollbackErr);
      }
    }
    const status = err.statusCode || (err.errorNum === 1 ? 200 : 500);
    const msg =
      err.statusCode === 400
        ? err.message
        : err.errorNum === 1
        ? "Cannot insert Duplicate Entry"
        : "Something went wrong";
    console.error("GET_INVOICE_NUM_ERROR", err);
    sendJsonResp(res, { status: err.statusCode ? "ERROR" : "DB_ERROR", desc: msg, err: { msg } }, status);
  } finally {
    if (connection) {
      try {
        await connection.release();
      } catch (releaseErr) {
        console.error("INVOICE_CONN_RELEASE_ERROR", releaseErr);
      }
    }
  }
}

async function signinUser(req, res) {
  const body = req.body;
  const email = body.email.toLowerCase();
  const query = `SELECT * FROM ADMIN.USER_TABLE WHERE EMAIL = '${email}'`;
  const selectResult = await executeDbQuery(query, res);
  const list = convertDbDataToJson(selectResult) || [];
  const data = {};
  let status = 200;
  if (list.length) {
    const userDetails = list[0];
    const decipherFunc = decipher(email);
    const password = decipherFunc(userDetails.password);
    if (password === body.password) {
      data.success = true;
      data.userDetails = { ...userDetails };
      delete data.userDetails.password;
    } else {
      data.success = false;
      data.msg = "Incorrect Password";
      data.errField = "password";
      status = 422;
    }
  } else {
    data.success = false;
    data.msg = "User does not exist. Please Create account.";
    data.errField = "email";
    status = 401;
  }
  sendJsonResp(res, data, status);
}

async function registerUser(req, res) {
  const body = req.body;
  const email = body.email.toLowerCase();
  const cipherFunc = cipher(email);
  const password = cipherFunc(body.password);
  const query = `INSERT INTO ADMIN.USER_TABLE (FIRSTNAME, EMAIL, PASSWORD, NAMESPACE) 
  VALUES ('${body.name}', '${email}', '${password}', '${body.namespace}')`;
  const insertResult = await executeDbQuery(query, res);
  const data = {};
  let status = 200;
  if (insertResult) {
    if (insertResult.rowsAffected) {
      data.success = true;
      data.msg = "User registered";
      data.userDetails = { ...body, firstname: body.name };
      delete data.userDetails.password;
      delete data.userDetails.password1;
    } else {
      data.success = false;
      data.msg = "User already exists";
      data.errField = "email";
      status = 422;
    }
  } else {
    data.success = false;
    data.msg = "Something went wrong try again after some time";
    status = 404;
  }
  sendJsonResp(res, data, status);
}

module.exports = {
  saveContactData,
  getContactQueries,
  getTestData,
  saveNewPartyData,
  saveDocketData,
  getCompanyNames,
  getDockets,
  getDataForInvoice,
  getDataToUpadate,
  updateDocketData,
  updateRateList,
  getInvoiceOrgs,
  getInvoiceNum,
  signinUser,
  registerUser,
};
