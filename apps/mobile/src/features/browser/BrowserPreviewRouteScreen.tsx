import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type {
  PreviewStreamControl,
  PreviewStreamInput,
} from "@t3tools/client-runtime/preview/server-browser-stream";
import type { MenuAction } from "@react-native-menu/menu";
import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import * as Dialog from "../../components/ui/Dialog";
import { useIsFocused, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { normalizePreviewUrl, previewPdfAssetUrl } from "@t3tools/shared/preview";
import * as Option from "effect/Option";
import { msg, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Platform, type TextInputInstance, View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";

import { ControlPill } from "../../components/ui/ControlPill";
import { Menu } from "../../components/ui/Menu";
import { useContentTopInset } from "../../components/ui/useBarInset";

import { useAppForeground } from "../../lib/appState";

import { useAtomCommand } from "../../state/use-atom-command";
import { previewEnvironment, useThreadServerBrowserTabs } from "../../state/preview";
import { usePreparedConnection } from "../../state/session";
import { useSoftKeyboardShowing } from "../keyboard/useSoftKeyboardShowing";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { BrowserChrome } from "./BrowserBar";
import { BrowserTabMenu } from "./BrowserTabMenu";
import { browserTabTitle, browserTabUrl, latestBrowserTab } from "./browserTabs";
import {
  PreviewStreamWebView,
  type PreviewPictureInPictureState,
  type PreviewStreamRef,
} from "./PreviewStreamWebView";

const NO_PICTURE_IN_PICTURE: PreviewPictureInPictureState = { supported: false, active: false };

type BrowserPreviewRouteScreenProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly threadId: string;
  readonly tabId?: string;
}>;

export function BrowserPreviewRouteScreen({ route }: BrowserPreviewRouteScreenProps) {
  const navigation = useNavigation();
  const onClose = () => navigation.goBack();
  const { environmentId, threadId } = route.params;
  if (!environmentId?.trim() || !threadId?.trim()) {
    return <BrowserUnavailableScreen onClose={onClose} />;
  }
  return (
    <BrowserPreviewScreen
      environmentId={EnvironmentId.make(environmentId)}
      threadId={ThreadId.make(threadId)}
      initialTabId={route.params.tabId ?? null}
      onClose={onClose}
    />
  );
}

function BrowserUnavailableScreen({ onClose }: { readonly onClose: () => void }) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const contentTopInset = useContentTopInset();
  return (
    <View
      className="flex-1 bg-sheet"
      style={{ paddingTop: contentTopInset, paddingBottom: insets.bottom }}
    >
      <SheetHeader
        title={gt({ context: "screen title" })`Browser`}
        onClose={onClose}
        accessibilityLabel={gt`Close browser`}
      />
    </View>
  );
}

function BrowserPreviewScreen({
  environmentId,
  threadId,
  initialTabId,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly initialTabId: string | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const { themeVariables } = useAppearancePreferences();
  const prepared = usePreparedConnection(environmentId);
  const httpBaseUrl = Option.isSome(prepared) ? prepared.value.httpBaseUrl : null;
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const [selectedTabId, setSelectedTabId] = useState(initialTabId);
  const [pictureInPicture, setPictureInPicture] = useState(NO_PICTURE_IN_PICTURE);
  const [streaming, setStreaming] = useState(false);
  const [control, setControl] = useState<PreviewStreamControl | null>(null);
  const streamRef = useRef<PreviewStreamRef>(null);
  const addressInputRef = useRef<TextInputInstance>(null);
  const pendingInputRef = useRef<PreviewStreamInput | null>(null);
  const keyboardVisible = useSoftKeyboardShowing();
  const keyboardHeight = useKeyboardState((state) => state.height);
  const keyboardInset = keyboardVisible ? Math.round(keyboardHeight) : 0;
  const { tabs, loaded } = useThreadServerBrowserTabs({ environmentId, threadId, enabled: true });
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const canOpen = useAtomValue(previewEnvironment.open.permissionAtom(environmentId));
  const openingRef = useRef(false);
  const [opening, setOpening] = useState(false);
  const openAddress = async (url: string) => {
    if (!canOpen || !loaded || openingRef.current) return;
    openingRef.current = true;
    setOpening(true);
    try {
      const result = await openPreview({
        environmentId,
        input: { threadId, url, runtime: "server" },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        Dialog.alert(
          resolveMessage(msg("Could not open this address")),
          errorDisplayMessage(failure, resolveMessage) ?? "",
        );
      } else if (result._tag === "Success") {
        setSelectedTabId(result.value.tabId);
      }
    } finally {
      openingRef.current = false;
      setOpening(false);
    }
  };
  const openNewTab = async () => {
    if (!canOpen || !loaded || openingRef.current) return;
    openingRef.current = true;
    setOpening(true);
    try {
      const result = await openPreview({
        environmentId,
        input: { threadId, runtime: "server" },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        Dialog.alert(
          resolveMessage(msg("Could not open this address")),
          errorDisplayMessage(failure, resolveMessage) ?? "",
        );
      } else if (result._tag === "Success") {
        setPictureInPicture(NO_PICTURE_IN_PICTURE);
        setSelectedTabId(result.value.tabId);
      }
    } finally {
      openingRef.current = false;
      setOpening(false);
    }
  };
  const tab = tabs.find((entry) => entry.tabId === selectedTabId) ?? latestBrowserTab(tabs);
  const pageKey = tab !== undefined && "url" in tab.navStatus ? tab.navStatus.url : "";
  const pdfUri =
    tab?.navStatus._tag === "Success" ? previewPdfAssetUrl(tab.navStatus.url, httpBaseUrl) : null;
  const tabId = tab?.tabId ?? null;
  if (tabId !== null && tabId !== selectedTabId) {
    setPictureInPicture(NO_PICTURE_IN_PICTURE);
    setSelectedTabId(tabId);
  }
  const onPictureInPicture = (state: PreviewPictureInPictureState, detail?: string) => {
    setPictureInPicture({ supported: state.supported, active: state.active });
    if (detail) Dialog.alert(resolveMessage(msg("Picture in picture is unavailable")), detail);
  };
  const selectTab = (next: string) => {
    pendingInputRef.current = null;
    setPictureInPicture(NO_PICTURE_IN_PICTURE);
    setSelectedTabId(next);
  };
  const live = (focused && foreground) || pictureInPicture.active;

  const ready = streaming && control?.controller === "you";
  const command: PreviewStreamRef["command"] = (input) => streamRef.current?.command(input);
  // Browser navigation needs control. Queue the input, take control if possible, and run it once
  // the stream reports that this viewer owns the tab.
  const sendWithControl = (input: PreviewStreamInput) => {
    if (control?.controller === "you") {
      command(input);
      return;
    }
    if (control?.controller === "another-viewer") {
      Dialog.alert(
        resolveMessage(msg("Could not change this browser tab")),
        resolveMessage(msg("Another viewer has control")),
      );
      return;
    }
    pendingInputRef.current = input;
    if (control?.canOperate) command({ type: "takeControl" });
  };
  const handleControl = (next: PreviewStreamControl | null) => {
    setControl(next);
    if (pendingInputRef.current === null) return;
    if (next?.controller === "you") {
      const pending = pendingInputRef.current;
      pendingInputRef.current = null;
      command(pending);
    } else if (next?.controller === "another-viewer") {
      pendingInputRef.current = null;
      Dialog.alert(
        resolveMessage(msg("Could not change this browser tab")),
        resolveMessage(msg("Another viewer has control")),
      );
    } else if (next?.canOperate) {
      command({ type: "takeControl" });
    } else if (next !== null) {
      pendingInputRef.current = null;
      Dialog.alert(resolveMessage(msg("Could not change this browser tab")));
    }
  };
  const showPictureInPicture =
    // Android WebView cannot play video in picture in picture.
    Platform.OS === "ios" &&
    pictureInPicture.supported &&
    (pictureInPicture.active || pdfUri === null);
  const tabMenuActions: MenuAction[] = [
    ...(canOpen ? [{ id: "__new_tab__", title: resolveMessage(msg("New tab")) }] : []),
    ...tabs.map(
      (entry): MenuAction => ({
        id: entry.tabId,
        title: browserTabTitle(entry, resolveMessage),
        subtitle: browserTabUrl(entry),
        state: entry.tabId === tabId ? "on" : "off",
      }),
    ),
  ];

  return (
    // The route spans the Duo's rail, so the screen insets its own sides.
    <SafeAreaView
      edges={["left", "right"]}
      style={{ flex: 1, backgroundColor: themeVariables["--color-sheet-solid"] }}
    >
      <BrowserChrome
        key={tab ? `address:${tab.tabId}` : "address"}
        scrollsUnderBar={false}
        holdExpanded
        bar={{
          url: tab ? browserTabUrl(tab) : "",
          editable: loaded && canOpen && !opening,
          canGoBack: ready && (tab?.canGoBack ?? false),
          inputRef: addressInputRef,
          onFocus: () => streamRef.current?.hideKeyboard(),
          onClose,
          onBack: () => command({ type: "history", delta: -1 }),
          onReload: () => sendWithControl({ type: "reload" }),
          onSubmit: (value) => {
            const url = normalizedOrNull(value);
            if (url === null)
              Dialog.alert(
                resolveMessage(msg("Could not open this address")),
                resolveMessage(msg("Enter an http or https URL.")),
              );
            else if (tab) sendWithControl({ type: "navigate", url });
            else void openAddress(url);
          },
          trailing: (
            <>
              {showPictureInPicture ? (
                <ControlPill
                  icon={{
                    ios: pictureInPicture.active ? "pip.exit" : "pip.enter",
                    android: "visibility",
                  }}
                  accessibilityLabel={
                    pictureInPicture.active ? gt`Exit picture in picture` : gt`Picture in picture`
                  }
                  onPress={() => streamRef.current?.togglePictureInPicture()}
                />
              ) : null}
              {tabs.length > 1 ? (
                <Menu
                  accessible
                  accessibilityLabel={gt({ context: "browser tabs menu" })`Tabs`}
                  accessibilityRole="button"
                  actions={tabMenuActions}
                  onPressAction={({ nativeEvent }) => {
                    if (nativeEvent.event === "__new_tab__") void openNewTab();
                    else selectTab(nativeEvent.event);
                  }}
                >
                  <ControlPill
                    icon="square.on.square"
                    accessibilityLabel={gt({ context: "browser tabs menu" })`Tabs`}
                  />
                </Menu>
              ) : null}
              {tab ? (
                <BrowserTabMenu
                  environmentId={environmentId}
                  tab={tab}
                  streaming={streaming}
                  keyboardVisible={keyboardVisible}
                  onNewTab={loaded && canOpen ? () => void openNewTab() : undefined}
                  onKeyboard={
                    ready
                      ? () => {
                          if (keyboardVisible) streamRef.current?.hideKeyboard();
                          else streamRef.current?.showKeyboard();
                        }
                      : undefined
                  }
                  onDrag={ready ? () => streamRef.current?.armTouchDrag() : undefined}
                  onPaste={ready ? () => streamRef.current?.paste() : undefined}
                  onReleaseControl={ready ? () => command({ type: "releaseControl" }) : undefined}
                />
              ) : null}
            </>
          ),
        }}
      >
        {() =>
          tab ? (
            live ? (
              <PreviewStreamWebView
                key={`stream:${tab.tabId}`}
                environmentId={environmentId}
                threadId={threadId}
                tabId={tab.tabId}
                pdfUri={pdfUri}
                ref={streamRef}
                interactive
                background={themeVariables["--color-sheet-solid"]}
                keyboardInset={keyboardInset}
                pageKey={pageKey}
                onPageInteraction={() => addressInputRef.current?.blur()}
                onPictureInPicture={onPictureInPicture}
                onStreamingChange={setStreaming}
                onControl={handleControl}
              />
            ) : (
              <View className="flex-1" />
            )
          ) : (
            <View className="flex-1 items-center justify-center">
              {focused && foreground && (!loaded || opening) ? (
                <AppActivityIndicator color={themeVariables["--color-icon"]} />
              ) : null}
            </View>
          )
        }
      </BrowserChrome>
    </SafeAreaView>
  );
}

function normalizedOrNull(value: string): string | null {
  try {
    return normalizePreviewUrl(value);
  } catch {
    return null;
  }
}
