<script lang="ts">
  import { api, type Row, type View } from "$lib/api";
  let { rows, order, view }: { rows: Row[]; order: string[]; view: View | null } = $props();
  let frame: HTMLIFrameElement;
  let error = $state("");

  async function loadLibrary() {
    if (!view || !frame?.contentWindow) return;
    const profile = view.profile;
    const build = view.build;
    const version = view.game_version || String(build || "未知");
    try {
      const shared = await api.profileExport();
      if (view?.profile !== profile || shared.name !== profile) return;
      const native = rows.filter(r => r.kind === "mod").map(r => ({
        id: r.id, name: r.name, source: "PZMM 扫描 · " + r.source,
        requires: r.requires, clashes: r.incompatible, after: r.load_after, before: r.load_before,
        on: r.on, missing: r.missing,
        problem: r.missing ? "未找到模组文件" : (build === 41 && r.only42 || build === 42 && r.only41) ? "不支持目标 Build" : ""
      }));
      const pos = new Map(order.map((id,i) => [id,i]));
      native.sort((a,b) => (pos.get(a.id) ?? Infinity) - (pos.get(b.id) ?? Infinity));
      const state = { native, active:native.filter(r=>r.on).map(r=>r.id), maps:shared.maps,
        workshop:shared.workshop, infos:[], choices:[], rules:[], groups:"", version,
        label:profile + " · PZMM 扫描（仅按大版本筛选，精确版本请读取模组目录）" };
      frame.contentWindow?.postMessage(JSON.parse(JSON.stringify({ type:"pz-planner-library", state })), location.origin);
      error = "";
    } catch (e) {
      error = "配置读取失败，可在规划器内手动读取目录。" + String(e);
    }
  }
</script>
{#if error}<p role="alert">{error}</p>{/if}
<iframe title="模组组合规划器" src="/planner/index.html" bind:this={frame} onload={loadLibrary}></iframe>
<style>
  iframe { border: 0; width: 100%; flex: 1; min-height: 440px; background: #171c1a; }
</style>