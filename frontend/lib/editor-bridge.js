// 编辑器命令面与目录模型的轻量 lib 供给缝：
// 让常驻入口的 CommandPalette 无需静态 import ChapterEditorPanel.jsx；
// 写作页挂载（mountChapterEditor）时注册真实提供者，未挂载时返回无害占位面。
const EMPTY_MODEL = { volumes: [], chapters: [], version: 0 };
const NULL_ACTIONS = {
	saveChapter: () => Promise.resolve(),
	selectChapter: () => Promise.resolve(),
};

let apiProvider = null;
let listModelProvider = null;

export function bindEditorBridge({ getApi, getListModel }) {
	apiProvider = typeof getApi === "function" ? getApi : null;
	listModelProvider = typeof getListModel === "function" ? getListModel : null;
}

export function getEditorActions() {
	return apiProvider ? apiProvider() : NULL_ACTIONS;
}

export function getEditorListModelIfBound() {
	return listModelProvider ? listModelProvider() : EMPTY_MODEL;
}
