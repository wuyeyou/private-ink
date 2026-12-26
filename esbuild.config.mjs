import esbuild from "esbuild";
import process from "node:process";

// 同一份插件可连接任意用户配置的自托管服务。开发模式只增加源码映射和监听。
const production = process.argv[2] === "production";
const options = {
	entryPoints: ["src/index.ts"],
	bundle: true,
	external: ["obsidian"],
	loader: { ".svg": "text" },
	format: "cjs",
	target: "es2022",
	sourcemap: production ? false : "inline",
	outfile: "main.js",
	minify: production,
};

if (production) {
	await esbuild.build(options);
} else {
	const context = await esbuild.context(options);
	await context.watch();
}
