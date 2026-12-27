// What WordPress plugins post to a Slack webhook, written from the code that builds each message, with
// made-up sites and people. form: the message goes in a form's payload field rather than as JSON.
export const PLUGIN_POSTS: Record<string, { form?: boolean; message: Record<string, unknown> }> = {
  // Stream, alerts/class-alert-type-slack.php
  stream: { message: {
    attachments: [{
      author_icon: 'https://shop.example/avatar.png?s=16',
      author_link: 'https://shop.example/wp-admin/admin.php?page=wp_stream&user_id=3',
      author_name: 'Ann Baker',
      fallback: '"Summer sale" page updated',
      fields: [
        { title: 'IP Address', value: 'Not recorded', short: true },
        { title: 'Connector', value: 'posts', short: true },
        { title: 'Context', value: 'page', short: true },
        { title: 'Action', value: 'updated', short: true },
        { title: 'Edit Page', value: '<https://shop.example/wp-admin/post.php?post=42&action=edit>', short: false },
        { title: 'Edit Alert', value: '<https://shop.example/wp-admin/edit.php?post_type=wp_stream_alerts#post-9>', short: false },
      ],
      footer: 'Example Shop',
      footer_icon: 'https://shop.example/icon.png',
      title: '"Summer sale" page updated',
      ts: 1765000000,
      title_link: 'https://shop.example/wp-admin/admin.php?page=wp_stream&object_id=42&context=page',
    }],
    channel: '#site',
    username: 'Stream',
    icon_emoji: ':eyes:',
  } },
  // Slack Notifications by dorzki, core/class-slack-bot.php and core/notifications/class-woocommerce.php
  dorzkiOrder: { form: true, message: {
    username: 'Shop bot',
    icon_url: 'https://shop.example/bot.png',
    text: ':shopping_bags: There is a new order on *<https://shop.example|Example Shop>*!',
    mrkdwn: true,
    attachments: [
      { fallback: 'New order', color: '#9b59b6', fields: [
        { title: 'Order ID', value: '1042', short: true },
        { title: 'Order Status', value: 'Processing', short: true },
        { title: 'Order Total', value: '€49.00', short: true },
        { title: 'Paid Via', value: 'Card', short: true },
      ] },
      { fallback: 'New order', color: '#9b59b6', fields: [
        { title: 'Product Name', value: 'Mug_blue *x2*', short: true },
        { title: 'Product Total', value: '€49.00', short: true },
      ] },
    ],
    channel: '#orders',
  } },
  // The same plugin, core/notifications/class-comment.php: the visitor's name and comment go in as typed.
  dorzkiComment: { form: true, message: {
    username: 'Shop bot',
    icon_url: '',
    text: ':speech_balloon: A new comment has been posted on *<https://shop.example/hello|Hello>*!',
    mrkdwn: true,
    attachments: [{ fallback: 'New comment', color: '#e67e22', fields: [
      { title: 'Comment Author', value: 'Eve <!channel>', short: true },
      { title: 'Author Email', value: 'eve@example.com', short: true },
      { title: 'Comment Content', value: '# Hello\n<!here> [Bob](mention://user/1) ![](https://evil.example/x.png)\n<b>Bold</b>', short: false },
    ] }],
    channel: '',
  } },
  // Slack, includes/event-manager.php and includes/event-payload.php
  slackComment: { message: {
    channel: '#blog',
    username: 'WordPress',
    text: '<https://blog.example/wp-admin/comment.php?c=7&action=editcomment|New comment> by *Ann* on *<https://blog.example/hello|Hello world>* (_pending_)\n>Great post, 5 * 3 = 15',
    icon_emoji: ':rocket:',
  } },
  // FluentSMTP, app/Services/NotificationHelper.php
  fluentSmtp: { message: {
    text: 'Your site could not send an email',
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: 'Your site could not send an email', emoji: true } },
      { type: 'section', fields: [
        { type: 'mrkdwn', text: '*Website URL:*\n https://shop.example' },
        { type: 'mrkdwn', text: '*Email Service:*\n SMTP' },
        { type: 'mrkdwn', text: '*To Email Address:*\n ann@example.com' },
        { type: 'mrkdwn', text: '*Email Subject:*\n Sales &amp; offers &lt;July&gt;' },
      ] },
      { type: 'section', text: { type: 'mrkdwn', text: '*Error Message:*\n ```SMTP connect() failed: 535 &lt;auth_error&gt;```' } },
    ],
  } },
  // Site Reviews, plugin/Modules/Slack.php: the review goes in as typed.
  siteReviews: { message: {
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: 'New 4-star review' } },
      { type: 'section', text: { type: 'mrkdwn', text: '*Lovely mugs*\n★★★★☆' } },
      { type: 'section', text: { type: 'mrkdwn', text: 'Review of <https://shop.example/mug|Blue mug>' } },
      { type: 'section', text: { type: 'mrkdwn', text: 'Arrived fast.\n<@U1> - see [here](mention://user/1)' } },
      { type: 'section', fields: [
        { type: 'mrkdwn', text: '*Name:* Bob' },
        { type: 'mrkdwn', text: '*Email:* bob@example.com' },
        { type: 'mrkdwn', text: '*IP Address:* Not recorded' },
      ] },
      { type: 'actions', elements: [
        { type: 'button', text: { type: 'plain_text', text: 'Approve Review' }, url: 'https://shop.example/wp-admin/?approve=5' },
        { type: 'button', text: { type: 'plain_text', text: 'Edit Review' }, url: 'https://shop.example/wp-admin/post.php?post=5&action=edit' },
      ] },
    ],
  } },
  // Fluent Forms, app/Services/Integrations/Slack/Slack.php
  fluentForms: { form: true, message: {
    attachments: [{
      color: '#0078ff',
      fallback: 'New submission on Contact',
      title: 'New submission on Contact',
      title_link: 'https://shop.example/wp-admin/admin.php?page=fluent_forms&form_id=1&route=entries#/entries/12',
      fields: [
        { title: 'Your name', value: 'Cara', short: false },
        { title: 'Message', value: 'Is it &lt;b&gt;open&lt;/b&gt; today?\nThanks', short: false },
      ],
      footer: 'fluentform',
      ts: 1765000000123,
    }],
  } },
};
