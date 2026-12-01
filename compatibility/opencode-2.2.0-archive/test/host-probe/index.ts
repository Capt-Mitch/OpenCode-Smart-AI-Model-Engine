import { Plugin } from "@opencode/plugin";

export default Plugin.define({
  id: "smo-host-probe",
  async setup(ctx) {
    const [plugins, tools] = await Promise.all([ctx.plugin.list(), ctx.tool.list()]);
    const pluginSummary = Array.isArray(plugins)
      ? plugins.map((item: any) => ({ id: item.id, name: item.name, source: item.source }))
      : plugins;
    const toolIDs = Array.isArray(tools) ? tools.map((tool: any) => tool.id) : [];
    console.error("SMO_HOST_PROBE_PLUGINS=" + JSON.stringify(pluginSummary));
    console.error("SMO_HOST_PROBE_TOOLS=" + JSON.stringify(toolIDs));
  },
});
