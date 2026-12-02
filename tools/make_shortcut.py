"""Builds "docs/Music Guesser.shortcut": an iOS Shortcut that copies your most-played
Apple Music songs ("Title<TAB>Artist" per line) to the clipboard. Free: it reads the
library on the phone itself, so no Apple developer account is needed.

Run on a Mac, then sign:  shortcuts sign -m anyone -i build/unsigned.shortcut -o "docs/Music Guesser.shortcut"
"""
import os, plistlib, uuid

def U(): return str(uuid.uuid4()).upper()

def out(uid, name):
    return {"Value": {"OutputUUID": uid, "Type": "ActionOutput", "OutputName": name}, "WFSerializationType": "WFTextTokenAttachment"}

def prop(name):
    return {"Type": "Variable", "VariableName": "Repeat Item",
            "Aggrandizements": [{"Type": "WFPropertyVariableAggrandizement", "PropertyName": name}]}

find, text, endrep, comb, grp = U(), U(), U(), U(), U()
actions = [
    {"WFWorkflowActionIdentifier": "is.workflow.actions.filter.music",
     "WFWorkflowActionParameters": {"UUID": find, "WFContentItemSortProperty": "Play Count",
                                    "WFContentItemSortOrder": "Biggest First",
                                    "WFContentItemLimitEnabled": True, "WFContentItemLimitNumber": 100.0}},
    {"WFWorkflowActionIdentifier": "is.workflow.actions.repeat.each",
     "WFWorkflowActionParameters": {"GroupingIdentifier": grp, "WFControlFlowMode": 0, "WFInput": out(find, "Music")}},
    {"WFWorkflowActionIdentifier": "is.workflow.actions.gettext",
     "WFWorkflowActionParameters": {"UUID": text, "WFTextActionText": {
         "Value": {"string": "￼\t￼", "attachmentsByRange": {"{0, 1}": prop("Title"), "{2, 1}": prop("Artist")}},
         "WFSerializationType": "WFTextTokenString"}}},
    {"WFWorkflowActionIdentifier": "is.workflow.actions.repeat.each",
     "WFWorkflowActionParameters": {"GroupingIdentifier": grp, "WFControlFlowMode": 2, "UUID": endrep}},
    {"WFWorkflowActionIdentifier": "is.workflow.actions.text.combine",
     "WFWorkflowActionParameters": {"UUID": comb, "text": out(endrep, "Repeat Results"), "WFTextSeparator": "New Lines"}},
    {"WFWorkflowActionIdentifier": "is.workflow.actions.setclipboard",
     "WFWorkflowActionParameters": {"WFInput": out(comb, "Combined Text")}},
    {"WFWorkflowActionIdentifier": "is.workflow.actions.alert",
     "WFWorkflowActionParameters": {"WFAlertActionTitle": "Songs copied 🎧",
                                    "WFAlertActionMessage": "Go back to Music Guesser and tap “Paste my songs”.",
                                    "WFAlertActionCancelButtonShown": False}},
]
wf = {
    "WFWorkflowActions": actions,
    "WFWorkflowClientVersion": "2302.0.4",
    "WFWorkflowMinimumClientVersion": 900,
    "WFWorkflowMinimumClientVersionString": "900",
    "WFWorkflowIcon": {"WFWorkflowIconStartColor": 4282601983, "WFWorkflowIconGlyphNumber": 61440},
    "WFWorkflowImportQuestions": [], "WFWorkflowInputContentItemClasses": [],
    "WFWorkflowOutputContentItemClasses": [], "WFWorkflowTypes": [], "WFQuickActionSurfaces": [],
    "WFWorkflowHasShortcutInputVariables": False,
}
root = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
os.makedirs(os.path.join(root, "build"), exist_ok=True)
with open(os.path.join(root, "build", "unsigned.shortcut"), "wb") as f:
    plistlib.dump(wf, f, fmt=plistlib.FMT_BINARY)
print("wrote build/unsigned.shortcut")
