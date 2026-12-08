export const name = 'xi-wechat-group-pilot-tool-boundary';
export const inject = ['tools'];
export function apply(ctx) {
  ctx.tools.restrict({allow:[]});
  ctx.tools.guard(() => 'WeChat test group replies are delivered only by the room-bound transport.');
  // The owning runtime verifies schemas(mountedAgent) after all scoped effects are mounted.
}
