const {
  sendJsonResp,
  convertDbDataToJson,
  getAmountBasedOnCategory,
  handleErr,
  isMinChargeableWeightCol,
  parseNullablePositiveWeight,
} = require("./utils");
const { executeDbQuery } = require("./dbConnection");
const oracledb = require("oracledb");
const { getKeysString } = require("./tableStructures");

function handleInsertQueryResp(query, result, res, ...args) {
  const data = {
    status: "SUCCESS",
    desc: "DATA Saved",
    data: args,
  };
  sendJsonResp(res, data, 200);
}

function handleSelectQueryResp(query, result, res, obj) {
  const data = {
    status: "SUCCESS",
    desc: "",
    list: convertDbDataToJson(result),
    ...obj,
  };
  sendJsonResp(res, data, 200);
}

async function handleAddCompanyResp(query, result, res, formData, rateList) {
  const company_id = result.outBinds.new_company_id[0];
  const companyDetail = { company_id, company_name: formData.company_name };
  if (!rateList || !rateList.length) {
    handleInsertQueryResp(query, result, res, companyDetail);
  }
  const rateListResult = await insertInRateList(rateList, company_id, formData.company_name, res);
  rateListResult && handleInsertQueryResp("MULTIPLE INSERT IN RATE TABEL", rateListResult, res, companyDetail);
}

async function insertInRateList(rateList, company_id, company_name, res) {
  let insertRateListQuery = "INSERT ALL ";
  for (const obj of rateList) {
    const keysString = `company_id, ${getKeysString("rateList", obj)}`;
    let valString = `'${company_id}' `;
    for (const [key, val] of Object.entries(obj)) {
      valString += ",";
      if (isMinChargeableWeightCol(key)) {
        const parsedWeight = parseNullablePositiveWeight(val);
        if (Number.isNaN(parsedWeight)) {
          handleErr({ msg: `Invalid ${key} value: must be a positive number or empty` }, res, 206);
          return null;
        }
        valString += parsedWeight === null ? "NULL" : `${parsedWeight}`;
      } else {
        valString += `'${val}'`;
      }
    }
    insertRateListQuery += `INTO ADMIN.RATE_LIST_TABLE (${keysString}) VALUES (${valString}) `;
  }
  insertRateListQuery += "SELECT null FROM dual";
  const rateListResult = await executeDbQuery(insertRateListQuery, res);
  return rateListResult;
}

async function handleGetInvoiceDataResp(docketQuery, docketResult, res, formData, existingInvoiceRow = null) {
  const rateListQuery = `select * from RATE_LIST_TABLE WHERE COMPANY_ID=:company_id`;
  const rateListResult = await executeDbQuery(
    { query: rateListQuery, options: { company_id: Number(formData.company_id) } },
    res
  );
  if (rateListResult) {
    const docketList = convertDbDataToJson(docketResult);
    const ratesList = convertDbDataToJson(rateListResult);
    const ratesObj = {};
    let totalAmount = 0;

    ratesList.forEach((item) => (ratesObj[item.destination] = item));
    const updatedList = docketList.map((item) => {
      const obj = { ...item };
      if (!ratesObj[item.destination_category] && (!obj.amount || obj.amount === "NA")) {
        obj.amount = "NA";
      } else {
        totalAmount += Number(obj.amount);
        obj.amount = `₹ ${obj.amount}`;
      }
      obj.weight = Number(obj.weight).toFixed(3) + " Kg";
      return obj;
    });
    const orgKey = formData.org_key || "the_cyberintel";
    const data = {
      status: "SUCCESS",
      desc: "",
      docketList: updatedList,
      totalAmount: `₹ ${totalAmount}`,
      ...formData,
      org_key: orgKey,
      invoice_number: "",
      invoice_no: "",
      year_key: "",
    };

    let selectedInvoice = existingInvoiceRow ? [existingInvoiceRow] : null;
    if (!selectedInvoice) {
      const selectInvoiceQuery = `Select id, created_on, org_key, year_key, invoice_seq_num, invoice_no
        from INVOICE_TABLE
        where COMPANY_ID = :company_id
          AND FOR_MONTH = :for_month
          AND NVL(ORG_KEY, 'the_cyberintel') = :org_key`;
      const selectResult = await executeDbQuery(
        {
          query: selectInvoiceQuery,
          options: {
            company_id: Number(formData.company_id),
            for_month: `${formData.from_month} - ${formData.to_month}`,
            org_key: orgKey,
          },
        },
        res
      );
      if (!selectResult) return;
      selectedInvoice = convertDbDataToJson(selectResult);
    }

    if (selectedInvoice.length) {
      const inv = selectedInvoice[0];
      const rawCreatedOn = inv.created_on && inv.created_on !== "-" ? String(inv.created_on) : "";
      const invoiceDate = rawCreatedOn ? new Date(rawCreatedOn.split(", ").splice(0, 3).join(", ")) : null;
      data.invoice_number = inv.invoice_seq_num ?? inv.id;
      data.invoice_no = inv.invoice_no || "";
      data.org_key = inv.org_key || orgKey;
      data.year_key = inv.year_key || "";
      if (invoiceDate && !Number.isNaN(invoiceDate.getTime())) {
        data.invoice_date = invoiceDate.toDateString();
        data.due_date = new Date(invoiceDate.getTime() + 10 * 24 * 60 * 60 * 1000).toDateString();
      }
    }
    sendJsonResp(res, data, 200);
  }
}
async function updateAmountInDocket(companyDetails, extraFormFields, ratesList, res) {
  const startDate = new Date(new Date(extraFormFields.dockets_from_month).setHours(0, 0, 0, 0));
  const temp = new Date(extraFormFields.dockets_to_month);
  const endDate = new Date(temp.getFullYear(), temp.getMonth() + 1, 0);
  const selectQuery = `select * from DOCKET_DETAIL_TABLE WHERE(
    docket_date BETWEEN'${startDate.getTime()}' AND '${endDate.getTime()}' 
    ) AND (COMPANY_ID=${companyDetails.id})`;
  let docketList = await executeDbQuery(selectQuery, res);
  if (docketList) docketList = convertDbDataToJson(docketList);
  else return;
  const ratesObj = {};
  ratesList.forEach((item) => (ratesObj[item.destination] = item));
  if (Object.keys(ratesObj).length)
    for (let obj of docketList) {
      amount = getAmountBasedOnCategory(
        ratesObj,
        obj.destination_category,
        obj.weight,
        obj.docket_mode,
        obj.docket_discount
      );
      const updateQuery = `UPDATE DOCKET_DETAIL_TABLE SET AMOUNT = '${amount}' WHERE docket_num = '${obj.docket_num}'`;
      const updateResult = await executeDbQuery(updateQuery, res);
      if (!updateResult) return;
    }
  else return;

  return true;
}
module.exports = {
  handleInsertQueryResp,
  handleSelectQueryResp,
  handleAddCompanyResp,
  handleGetInvoiceDataResp,
  insertInRateList,
  updateAmountInDocket,
};
