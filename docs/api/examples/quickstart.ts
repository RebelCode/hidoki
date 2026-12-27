import { Hidoki } from '@hidoki/sdk';

// Lists the channels in a workspace and starts a thread in the first one.
export async function quickstart(hidoki: Hidoki, workspaceId: number) {
  const channels = await hidoki.call('listChannels', { params: { ws: workspaceId } });
  const channel = channels.data[0];
  if (!channel) throw new Error('The workspace has no channels this token can see');
  const thread = await hidoki.call('createThread', {
    params: { id: channel.id },
    body: { title: 'Release plan', content: 'Draft attached.' },
  });
  return { channel: channel.name, threadId: thread.id };
}
