export async function register() {
  // 确保这段代码只在 Node.js 服务端环境中运行
  // 避免在 Edge Runtime 或 浏览器端构建时触发
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const [{ initSuperAdmin }, { startControlPlaneScheduler }] = await Promise.all([
      import("./lib/bootstrap"),
      import("./lib/control-plane-scheduler"),
    ]);

    await initSuperAdmin();
    startControlPlaneScheduler();
  }
}
