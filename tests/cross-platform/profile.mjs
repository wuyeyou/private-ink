import Launcher from "obsidian-launcher";
const launcher = new Launcher();
launcher.resolveVersion = async () => [process.argv[4], process.argv[4]];
console.log(
  await launcher.setupConfigDir({
    vault: process.argv[2],
    appPath: process.argv[3],
  }),
);
