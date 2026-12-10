// A model allowed to read an account conclusion is not thereby allowed to copy it
// into a new persistent note, search query, workspace file, or delivery channel.
// These local reads neither accept free-form output nor publish a second copy.
const localReads: Record<string, true> = {
  finish_goal: true,
  get_user_prefs: true,
  list_tasks: true,
  get_task: true,
  list_followups: true,
  read_brief_cards: true,
  read_run_observation: true,
};
export const permitsMemoryContextTool = (name: string) => Object.hasOwn(localReads, name);
