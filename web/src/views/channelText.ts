import { t } from '../i18n/index.ts';
// Twist's wording for the inbox, channel and sidebar surfaces (twist-en-strings.json).
export const channelText = {
  get leavePublicChannelTitle() { return t('channelText.leavePublicChannel'); },
  get leavePublicChannelDescription() { return t('channelText.areYouSureYou'); },
  get leavePrivateChannelTitle() { return t('channelText.leavePrivateChannel'); },
  get leavePrivateChannelDescription() { return t('channelText.areYouSureYou2'); },
  get leavePrivateChannelLastPersonTitle() { return t('channelText.youCanTLeave'); },
  get leavePrivateChannelLastPersonDescription() { return t('channelText.everyPrivateChannelRequires'); },
  get leaveChannelAction() { return t('channelText.leaveChannel'); },
  get archiveChannelTitle() { return t('channelText.archiveChannel'); },
  get actionClose() { return t('channelText.close'); },
  get archiveChannelDescription() { return t('channelText.membersWillBeAble'); },
  get archiveChannelAction() { return t('channelText.archive'); },
  get unarchiveChannelTitle() { return t('channelText.unarchiveChannel'); },
  get unarchiveChannelDescription() { return t('channelText.allChannelMembersWill'); },
  get unarchiveChannelAction() { return t('channelText.unarchive'); },
  get deleteChannelTitle() { return t('channelText.deleteThisChannel'); },
  get deleteChannelDescription() { return t('channelText.areYouSureYou3'); },
  get deleteChannelCheckbox() { return t('channelText.yesIMSure'); },
  get deleteChannelAction() { return t('channelText.deleteForever'); },
};

export const createText = {
  get createHeader() { return t('channelText.createANewChannel'); },
  get addMembersHeader() { return t('channelText.addMembers'); },
  get manageMembersHeader() { return t('channelText.manageMembers'); },
  get notifyDefaultHeader() { return t('channelText.setDefaultParticipants'); },
  get notifyDefaultExplainer() { return t('channelText.selectThePeopleOr'); },
  get notifyDefaultEveryoneInChannelLabel() { return t('channelText.everyoneInChannel'); },
  get notifyDefaultDefaultRecipientsLabel() { return t('channelText.customDefaultParticipants'); },
  get channelNameLabel() { return t('channelText.iconAndName'); },
  get channelNamePlaceholder() { return t('channelText.namePlaceholder'); },
  get descriptionLabel() { return t('channelText.description'); },
  get descriptionPlaceholder() { return t('channelText.whatSTheChannel'); },
  get privacySettingsLabel() { return t('channelText.privacy'); },
  get publicPrivacyExplanation() { return t('channelText.anyoneOnYourTeam'); },
  get privatePrivacyExplanationShort() { return t('channelText.byInvitationOnly'); },
  get privatePrivacyExplanation() { return t('channelText.inviteOnlyOnlyAdmins'); },
  get alertsChannel() { return t('channelText.alertsChannel'); },
  get alertsChannelHint() { return t('channelText.alertsChannelHint'); },
  get addMembersLabel() { return t('channelText.addMembers'); },
  get addMembersPlaceholder() { return t('channelText.searchByName'); },
  get createAction() { return t('channelText.create'); },
  get saveAction() { return t('channelText.save'); },
  get backAction() { return t('channelText.back'); },
  get nextAction() { return t('channelText.next'); },
  get cancelAction() { return t('channelText.cancel'); },
  get inviteToTeam() { return t('channelText.canTFindSomeone'); },
  get cantFindSomeone() { return t('channelText.canTFindSomeone2'); },
};

export const settingsText = {
  get channelSettingsHeader() { return t('channelText.editChannel'); },
  get editChannelAction() { return t('channelText.editChannel'); },
  get manageMembersTab() { return t('channelText.manageMembers2'); },
  get addMembersPlaceholder() { return t('channelText.searchByName'); },
  get removeTrigger() { return t('channelText.remove'); },
  get leaveTrigger() { return t('channelText.leave'); },
  get removeConfirmationTitle() { return t('channelText.removeFromChannel'); },
  get leaveConfirmationTitle() { return t('channelText.leaveChannel2'); },
  get removeConfirmationDescription() { return t('channelText.areYouSureYou4'); },
  get leaveConfirmationDescription() { return t('channelText.areYouSureYou5'); },
  get removeConfirmationAction() { return t('channelText.remove'); },
  get leaveConfirmationAction() { return t('channelText.leave'); },
  get editChannelHeader() { return t('channelText.editChannel'); },
  get editChannelNamePlaceholder() { return t('channelText.nameYourChannel'); },
  get editChannelSaveAction() { return t('channelText.save'); },
};

export const browserText = {
  get title() { return t('channelText.channels'); },
  get searchPlaceholder() { return t('channelText.searchByChannelName'); },
  get label() { return t('channelText.chooseBetweenPublicChannels'); },
  get toJoin() { return t('channelText.toJoin'); },
  get joined() { return t('channelText.joined'); },
  get archived() { return t('channelText.archived'); },
  get newChannelAction() { return t('channelText.newChannel'); },
  get preview() { return t('channelText.preview'); },
  get view() { return t('channelText.view'); },
  get loading() { return t('channelText.loadingPublicChannels'); },
};

export const previewText = {
  get joinButtonText() { return t('channelText.joinChannel'); },
  get replyButtonText() { return t('channelText.joinToReply'); },
  get strongText() { return t('channelText.youRePreviewing'); },
  get subText() { return t('channelText.joinToReplyAnd'); },
};

export const archivedText = {
  get unarchiveButtonText() { return t('channelText.unarchiveChannel2'); },
  get unarchiveToReplyButtonText() { return t('channelText.unarchiveToReply'); },
  get strongText() { return t('channelText.thisChannelIsArchived'); },
  get canArchiveSubText() { return t('channelText.membersCanViewThreads'); },
  get cannotArchiveSubText() { return t('channelText.onlyTheChannelCreator'); },
};

export const inboxText = {
  get header() { return t('channelText.inbox'); },
  get zeroSubtitle() { return t('channelText.youVeHitInbox'); },
  get defaultInboxZeroQuote() { return t('channelText.timeToCreateOr'); },
  get activeTab() { return t('channelText.active'); },
  get doneTab() { return t('channelText.done'); },
  get mentionsTab() { return t('channelText.mentions'); },
  get favoritesTab() { return t('channelText.favorites'); },
  get tabsLabel() { return t('channelText.inboxThreadFilters'); },
  get marAllReadConfirmationTitle() { return t('channelText.areYouSureYou6'); },
  get markAllReadConfirmationDescription() { return t('channelText.thisActionCannotBe'); },
  get markAllReadConfirmationAction() { return t('channelText.markAllRead'); },
  get markAllDoneConfirmationTitle() { return t('channelText.areYouSureYou7'); },
  get markAllDoneConfirmationDescription() { return t('channelText.thisActionCannotBe'); },
  get markAllDoneConfirmationAction() { return t('channelText.markAllDone'); },
  get doneTabSubtextEmpty() { return t('channelText.findThreadsMarkedDone'); },
  get doneTabSubtextSome() { return t('channelText.doneIsBetterThan'); },
  get doneTabSubtextLots() { return t('channelText.looksLikeYouVe'); },
  get mentionsTabSubtextEmpty() { return t('channelText.threadsWhereYouGet'); },
  get mentionsTabSubtextSome() { return t('channelText.peopleAreTryingTo'); },
  get mentionsTabSubtextLots() { return t('channelText.looksLikeSomeoneIs'); },
  activeTabSubtextMorning: (count: number) => t('channelText.goodMorning', { count }),
  activeTabSubtextDay: (count: number) => t('channelText.goodAfternoon', { count }),
  activeTabSubtextEvening: (count: number) => t('channelText.goodEvening', { count }),
  get optionsLabel() { return t('channelText.inboxOptions'); },
  get markAllThreadsDone() { return t('channelText.markAllDone'); },
  get markAllThreadsRead() { return t('channelText.markAllRead'); },
};

export const menuText = {
  get editChannel() { return t('channelText.editChannel2'); },
  get addMembers() { return t('channelText.addMembers2'); },
  get copyLinkToChannel() { return t('channelText.copyLinkToChannel'); },
  get addToFavorites() { return t('channelText.addToFavorites'); },
  get autoMarkReadDaily() { return t('channelText.autoMarkReadDaily'); },
  get notifications() { return t('channelText.notifications'); },
  get notifyAll() { return t('channelText.notifyAll'); },
  get notifyMentions() { return t('channelText.notifyMentions'); },
  get notifyNone() { return t('channelText.notifyNone'); },
  get recurringThreads() { return t('recurring.menuEntry'); },
  get manageTemplates() { return t('ui.templates.manage'); },
  get removeFromFavorites() { return t('channelText.removeFromFavorites'); },
  get archiveChannel() { return t('channelText.archiveChannel2'); },
  get unarchiveChannel() { return t('channelText.unarchiveChannel3'); },
  get deleteChannel() { return t('channelText.deleteChannel'); },
  get addIntegrations() { return t('channelText.addIntegrations'); },
  get leaveChannel() { return t('channelText.leaveChannel3'); },
  get showClosedThreads() { return t('channelText.showClosedThreads'); },
  get hideClosedThreads() { return t('channelText.hideClosedThreads'); },
  get buttonDescription() { return t('channelText.channelOptions'); },
};

export const sidebarText = {
  get invitePeople() { return t('channelText.invitePeople'); },
  get favorites() { return t('channelText.favorites'); },
  get channels() { return t('channelText.channels'); },
  get alerts() { return t('sidebar.alerts'); },
  get browseChannels() { return t('channelText.browseChannels'); },
  get createNewChannel() { return t('channelText.createNewChannel'); },
  get newChannelItem() { return t('channelText.newChannel'); },
  get channelOverflowMenuTooltip() { return t('channelText.browseAddOrView'); },
};

export const listText = {
  get closedThreads() { return t('channelText.closedThreadsAreHidden'); },
  get loadingMore() { return t('channelText.loadingMoreThreads'); },
  get loadingFailed() { return t('channelText.couldnTLoadThreads'); },
  get newThread() { return t('channelText.newThread'); },
  get public() { return t('channelText.public'); },
  get private() { return t('channelText.private'); },
  get alerts() { return t('channelText.alerts'); },
  get draft() { return t('channelText.draft'); },
};

export const groupText = {
  get priority() { return t('channelText.priorityUnreads'); },
  get pinned() { return t('channelText.pinned'); },
  get latest() { return t('channelText.latest'); },
  get thisWeek() { return t('channelText.thisWeek'); },
  get lastWeek() { return t('channelText.lastWeek'); },
  get thisMonth() { return t('channelText.thisMonth'); },
  get thisYear() { return t('channelText.thisYear'); },
};

export const statusText = {
  get pinned() { return t('channelText.pinned'); },
  get closed() { return t('channelText.closed'); },
  get unread() { return t('channelText.unread'); },
  get saved() { return t('channelText.saved'); },
  get unreadAndSaved() { return t('channelText.unreadAndSaved'); },
  get mentioned() { return t('channelText.youHaveBeenMentioned'); },
  get failed() { return t('channelText.aCommentFailedTo'); },
};

export const fill = (text: string, vars: Record<string, string | number>): string => text.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(vars[k] ?? ''));
