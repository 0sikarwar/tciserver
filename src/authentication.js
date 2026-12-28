const https = require("https");

const authRquiredApis = [
  "/testdata",
  "/getcontactqueries",
  "/savenewpartydata",
  "/savedocketdata",
  "/getcompanynames",
  "/getdockets",
  "/getdataforinvoice",
  "/getdatatoupadate",
  "/updatedocketdata",
  "/updateratelist",
  "/invoiceorgs",
  "/getinvoicenum",
  "/tableData",
  "/executeDbQuery",
];

const isAuthorizedUser = (token) => {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: "users.thecyberintel.com",
      path: "/auth/verifyLogin",
      method: "GET",
      headers: {
        accept: "application/json, text/plain, */*",
        "x-auth": token,
      },
    };

    const req = https.request(options, (res) => {
      let data = "";
      res.on("data", (chunk) => {
        data += chunk;
      });

      res.on("end", () => {
        if (res.statusCode === 200) {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            resolve(true);
          }
        } else {
          resolve(false);
        }
      });
    });

    req.on("error", (e) => {
      console.error(e);
      resolve(false);
    });

    req.end();
  });
};
module.exports = { isAuthorizedUser, authRquiredApis };
