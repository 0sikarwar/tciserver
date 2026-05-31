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
      if (res.statusCode === 200) {
        resolve(true);
      } else {
        resolve(false);
      }
    });

    req.on("error", (e) => {
      console.error(e);
      resolve(false);
    });

    req.end();
  });
};
module.exports = { isAuthorizedUser, authRquiredApis };
