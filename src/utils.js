const { destinationGroupList } = require("./data");

function sendJsonResp(res, data = {}, status = 200, header = {}) {
  const responseHeader = {
    "Content-Type": "application/json",
    ...header,
  };
  res.writeHead(status, responseHeader);
  res.write(JSON.stringify(data));
  res.end();
}
function handleErr(err, res, status) {
  console.error(err);
  sendJsonResp(
    res,
    { status: err.msg ? "FAILURE" : "SOMETHING_WENT_WRONG", desc: "Something went wrong", err },
    status || 500
  );
}

function convertDbDataToJson(dbData) {
  const { metaData, rows } = dbData;
  const formattedRowsList = rows.map((row) => {
    const obj = {};
    row.forEach((item, i) => {
      if (metaData[i].name.toLowerCase().includes("date") && !metaData[i].name.toLowerCase().includes("update"))
        obj[metaData[i].name.toLowerCase()] = new Date(parseInt(item)).toDateString();
      else obj[metaData[i].name.toLowerCase()] = item;
    });
    return obj;
  });
  return formattedRowsList;
}

function getDestinationCategory(destination) {
  const city = destination.split(", ")[0] || "";
  const state = destination.split(", ")[1] || "";
  let category = city.toLowerCase() === "guwahati" ? "Guwahati" : "";
  if (category) return category;
  for (const [key, val] of Object.entries(destinationGroupList)) {
    if (val.includes(state.toLowerCase()) || val.includes(city.toLowerCase())) {
      category = key;
      break;
    }
  }
  return category;
}

const MIN_CHARGEABLE_WEIGHT_COLS = ["min_chargeable_weight_sur", "min_chargeable_weight_air"];

function isMinChargeableWeightCol(key) {
  return MIN_CHARGEABLE_WEIGHT_COLS.includes(String(key).toLowerCase());
}

function getDefaultMinChargeableWeight(cat, mode) {
  return cat === "HR, PB and HP" || mode === "Air" ? 3 : 5;
}

function parseNullablePositiveWeight(val) {
  if (val === null || val === undefined || (typeof val === "string" && val.trim() === "")) {
    return null;
  }
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) {
    return NaN;
  }
  return num;
}

function getAmountBasedOnCategory(ratesObj, cat, weight, mode, discount) {
  let amount = null;
  if (!ratesObj[cat]) {
    amount = "NA";
  } else {
    const rateEntry = ratesObj[cat];
    if (weight <= 0.25) {
      amount = rateEntry.upto250gms || rateEntry.upto250Gms;
    } else if (weight <= 0.5) {
      amount = rateEntry.upto500gms || rateEntry.upto500Gms;
    } else if (weight <= 1) {
      amount = rateEntry.upto1kg || rateEntry.upto1Kg;
    } else {
      const defaultMultiplier = getDefaultMinChargeableWeight(cat, mode);
      const rawMinWeight =
        mode === "Air"
          ? rateEntry.min_chargeable_weight_air !== undefined
            ? rateEntry.min_chargeable_weight_air
            : rateEntry.MIN_CHARGEABLE_WEIGHT_AIR
          : rateEntry.min_chargeable_weight_sur !== undefined
          ? rateEntry.min_chargeable_weight_sur
          : rateEntry.MIN_CHARGEABLE_WEIGHT_SUR;
      const parsedMinWeight = Number(rawMinWeight);
      const multiplier =
        Number.isFinite(parsedMinWeight) && parsedMinWeight > 0 ? parsedMinWeight : defaultMultiplier;
      let tempRate = rateEntry.above1kgsur || rateEntry.above1kgSur;
      if (mode === "Air" && Number(rateEntry.above1kgair || rateEntry.above1KgAir)) {
        tempRate = rateEntry.above1kgair || rateEntry.above1KgAir;
      }
      tempRate -= discount || 0;
      if (weight <= multiplier) {
        amount = Number(tempRate) * multiplier;
      } else {
        amount = Number(tempRate) * Math.ceil(weight);
      }
    }
  }
  return amount;
}

function getTimestamp(str, splitter = "/") {
  const arr = str.split(splitter);
  if (arr.length <= 1) {
    const date = new Date(str);
    if (!isNaN(date.getTime())) return date.getTime();
  }
  arr.forEach((item, i) => {
    if (item.length < 2) {
      arr[i] = "0" + item;
    }
  });
  return new Date(`${arr[1]}-${arr[0]}-${arr[2]}`).getTime();
}

function cipher(salt) {
  const textToChars = (text) => text.split("").map((c) => c.charCodeAt(0));
  const byteHex = (n) => ("0" + Number(n).toString(16)).substr(-2);
  const applySaltToChar = (code) => textToChars(salt).reduce((a, b) => a ^ b, code);

  return (text) => text.split("").map(textToChars).map(applySaltToChar).map(byteHex).join("");
}

function decipher(salt) {
  const textToChars = (text) => text.split("").map((c) => c.charCodeAt(0));
  const applySaltToChar = (code) => textToChars(salt).reduce((a, b) => a ^ b, code);
  return (encoded) =>
    encoded
      .match(/.{1,2}/g)
      .map((hex) => parseInt(hex, 16))
      .map(applySaltToChar)
      .map((charCode) => String.fromCharCode(charCode))
      .join("");
}
module.exports = {
  sendJsonResp,
  convertDbDataToJson,
  handleErr,
  getDestinationCategory,
  getTimestamp,
  getAmountBasedOnCategory,
  getDefaultMinChargeableWeight,
  isMinChargeableWeightCol,
  parseNullablePositiveWeight,
  cipher,
  decipher,
};
