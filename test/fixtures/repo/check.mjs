if (process.env.AGENTGATE_CHECK_FAIL === "1") {
  console.log("check: broken");
  process.exit(1);
}
console.log("check: ok");
