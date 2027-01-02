// The pending-question bottom sheet (#599): question cards hoisted out of the
// transcript into one sheet above the composer, so the transcript stays
// readable above it. It opens at half height (or content height when shorter),
// drags by its header between a slim bar, half, and full, collapses when
// the reader starts scrolling the transcript, and collapses when its body
// is pulled down past the top (overscroll on iOS, a pan measured at the top
// on Android, where the scroll view reports no negative offset). Android
// Back collapses an open sheet instead of leaving the thread.
// Collapsing only hides the cards:
// they stay mounted, so typed input survives and nothing is answered,
// cancelled, or timed out by the sheet itself. Detent geometry and snap rules
// live in `state/questionSheetModel.ts`.
import { createContext, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { BackHandler, Keyboard, Platform, StyleSheet, View, useWindowDimensions, type ScrollView } from "react-native";
import { useFocusEffect } from "expo-router";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  FadeIn,
  FadeOut,
  ReduceMotion,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { SIZE, withMomentum } from "../components/liquid/motion";
import { QuestionScrollResetContext } from "../components/beui/ApprovalCard";
import {
  QUESTION_BAR_HEIGHT,
  backCollapseDetent,
  bodyPullCollapseDetent,
  collapseQuestionDetent,
  expandQuestionDetent,
  overscrollCollapseDetent,
  questionSheetHeights,
  resetQuestionDetent,
  scrollCollapseDetent,
  snapQuestionDetent,
  tapQuestionDetent,
  type QuestionSheetDetent,
} from "../state/questionSheetModel";
import { EdgeFadeScroll } from "../ui/EdgeFadeScroll";
import { Icon, T } from "../ui/primitives";
import { AttentionDot } from "../ui/TaskGlyphs";
import { radius, space, useTheme } from "../ui/theme";

/** Approval ids currently hoisted into the sheet; their transcript rows leave
 *  a quiet placeholder instead of a second copy of the card. */
export const HoistedQuestionsContext = createContext<ReadonlySet<string>>(new Set());

export function QuestionSheet({
  questionIds,
  collapseSignal,
  children,
}: {
  /** Every pending question in the sheet; a new id resets it to half height. */
  questionIds: readonly string[];
  /** Incremented when the reader starts scrolling the transcript. */
  collapseSignal: number;
  children: ReactNode;
}) {
  const { colors } = useTheme();
  const { height: viewportHeight } = useWindowDimensions();
  const reduced = useReducedMotion();
  const [detent, setDetent] = useState<QuestionSheetDetent>("half");
  // Start unmeasured-but-tall so the sheet opens at half height and only
  // shrinks once the cards report a shorter content height.
  const [contentHeight, setContentHeight] = useState(viewportHeight);
  // The keyboard shares the screen too: the caps shrink while it is up so
  // the transcript keeps a readable strip above the sheet.
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  useEffect(() => {
    const show = Keyboard.addListener("keyboardDidShow", (e) => setKeyboardHeight(e.endCoordinates.height));
    const hide = Keyboard.addListener("keyboardDidHide", () => setKeyboardHeight(0));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  const heights = questionSheetHeights({ viewportHeight: viewportHeight - keyboardHeight, contentHeight });
  const height = useSharedValue(heights.half);
  const dragStart = useSharedValue(heights.half);
  const dragFloor = useSharedValue(heights.collapsed);
  const dragCeiling = useSharedValue(heights.full);
  const detentRef = useRef(detent);
  detentRef.current = detent;
  const heightsRef = useRef(heights);
  heightsRef.current = heights;
  const scrollRef = useRef<ScrollView>(null);
  // A step change in the sheet's one card reopens at its top; with several cards the sheet top is
  // a different card, so no reset is offered and the reader keeps their place.
  const scrollToTop = useCallback(() => scrollRef.current?.scrollTo({ y: 0, animated: false }), []);
  const resetScroll = questionIds.length === 1 ? scrollToTop : null;

  const settle = (next: QuestionSheetDetent, velocityY = 0) => {
    // Every collapse path (tap, drag, transcript scroll, body pull,
    // Android Back, accessibility action) drops the keyboard from here.
    if (next === "collapsed") Keyboard.dismiss();
    setDetent(next);
    const target = heightsRef.current[next];
    // Reduced motion: state changes are instant, no spring travel.
    height.set(reduced ? target : withSpring(target, withMomentum(SIZE, -velocityY)));
  };
  const settleRef = useRef(settle);
  settleRef.current = settle;

  // Android Back with the sheet up collapses it and stays in the thread.
  // It never answers or cancels the question, and once collapsed Back
  // leaves the thread as usual. Focus-scoped, so a screen pushed above
  // the thread keeps its own Back.
  useFocusEffect(
    useCallback(() => {
      if (Platform.OS !== "android") return;
      const listener = BackHandler.addEventListener("hardwareBackPress", () => {
        const next = backCollapseDetent(detentRef.current);
        if (!next) return false;
        settleRef.current(next);
        return true;
      });
      return () => listener.remove();
    }, []),
  );

  // A new question resets to half height so it is seen; one settling while
  // others remain leaves the sheet where the reader put it.
  const previousIds = useRef<readonly string[]>(questionIds);
  useEffect(() => {
    const reset = resetQuestionDetent(previousIds.current, questionIds);
    previousIds.current = questionIds;
    if (reset && detentRef.current !== reset) settleRef.current(reset);
  }, [questionIds]);

  // Scrolling the transcript yields the screen to it and drops the keyboard.
  const seenCollapse = useRef(collapseSignal);
  useEffect(() => {
    if (collapseSignal === seenCollapse.current) return;
    seenCollapse.current = collapseSignal;
    const next = scrollCollapseDetent(detentRef.current);
    if (next) settleRef.current(next);
  }, [collapseSignal]);

  // Content or viewport changes (rotation, a card growing) re-fit the detent
  // the sheet is already in, without changing which detent that is.
  useEffect(() => {
    dragFloor.set(heights.collapsed);
    dragCeiling.set(heights.full);
    const target = heights[detent];
    height.set(reduced ? target : withSpring(target, { ...SIZE, reduceMotion: ReduceMotion.System }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [heights.collapsed, heights.half, heights.full]);

  // Dragging or collapsing drops the keyboard on both platforms; choosing an
  // option does the same from the card's own change handler.
  const dismissKeyboard = () => Keyboard.dismiss();
  const applySnap = (translationY: number, velocityY: number) => {
    const next = snapQuestionDetent({
      from: detentRef.current,
      translationY,
      velocityY,
      heights: heightsRef.current,
    });
    settleRef.current(next, velocityY);
  };
  const applyTap = () => settleRef.current(tapQuestionDetent(detentRef.current, heightsRef.current));
  const pan = Gesture.Pan()
    .activeOffsetY([-8, 8])
    .onStart(() => {
      dragStart.set(height.get());
      scheduleOnRN(dismissKeyboard);
    })
    .onUpdate((e) => {
      height.set(Math.min(dragCeiling.get(), Math.max(dragFloor.get(), dragStart.get() - e.translationY)));
    })
    .onEnd((e) => {
      scheduleOnRN(applySnap, e.translationY, e.velocityY);
    });
  const tap = Gesture.Tap().onEnd((_e, success) => {
    if (success) scheduleOnRN(applyTap);
  });
  const headerGesture = Gesture.Race(pan, tap);

  // Android body pull: the scroll view clamps its offset at 0, so a pan
  // running beside the native scroll (the PullRefresh pattern) measures the
  // pull instead. Travel only counts while the body already sits at its
  // top, so scrolling back up to the top never collapses the sheet; pulling
  // on past it does, at the same commit distance as iOS overscroll.
  const bodyOffset = useSharedValue(0);
  const pullAnchor = useSharedValue(0);
  const pullAnchored = useSharedValue(false);
  const applyBodyPull = (pullY: number) => {
    const next = bodyPullCollapseDetent(detentRef.current, pullY);
    if (next) settleRef.current(next);
  };
  const bodyGesture = Gesture.Simultaneous(
    Gesture.Native(),
    Gesture.Pan()
      .enabled(Platform.OS === "android" && detent !== "collapsed")
      .activeOffsetY(12)
      .onBegin(() => {
        // Starting at the top counts the whole pull; reaching the top
        // mid-gesture re-anchors in onUpdate instead.
        pullAnchored.set(bodyOffset.get() <= 1);
        pullAnchor.set(0);
      })
      .onUpdate((e) => {
        if (bodyOffset.get() <= 1) {
          if (!pullAnchored.get()) {
            pullAnchored.set(true);
            pullAnchor.set(e.translationY);
          }
        } else {
          pullAnchored.set(false);
        }
      })
      .onEnd((e) => {
        if (pullAnchored.get()) scheduleOnRN(applyBodyPull, e.translationY - pullAnchor.get());
      })
      .onFinalize(() => {
        pullAnchored.set(false);
      }),
  );

  const sheetStyle = useAnimatedStyle(() => ({ height: height.get() }));
  const count = questionIds.length;
  const label = count === 1 ? "Question waiting" : `${count} questions waiting`;
  const collapsed = detent === "collapsed";
  const body = (
    <EdgeFadeScroll
      scrollRef={scrollRef}
      nestedScrollEnabled
      alwaysBounceVertical
      scrollEventThrottle={16}
      onScroll={(e) => {
        bodyOffset.set(e.nativeEvent.contentOffset.y);
        const next = overscrollCollapseDetent(detentRef.current, e.nativeEvent.contentOffset.y);
        if (next) settleRef.current(next);
      }}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="interactive"
      pointerEvents={collapsed ? "none" : "auto"}
      accessibilityElementsHidden={collapsed}
      importantForAccessibility={collapsed ? "no-hide-descendants" : "auto"}
      onContentSizeChange={(_width, bodyHeight) => setContentHeight(QUESTION_BAR_HEIGHT + bodyHeight)}
      contentContainerStyle={{ paddingHorizontal: space.md, paddingBottom: space.md, gap: space.md }}
      style={{ flex: 1 }}
    >
      <QuestionScrollResetContext.Provider value={resetScroll}>{children}</QuestionScrollResetContext.Provider>
    </EdgeFadeScroll>
  );

  return (
    <Animated.View
      entering={FadeIn.duration(180).reduceMotion(ReduceMotion.System)}
      exiting={FadeOut.duration(140).reduceMotion(ReduceMotion.System)}
      style={[
        {
          borderRadius: radius.lg,
          borderCurve: "continuous",
          backgroundColor: colors.surface,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: colors.line,
          boxShadow: "0 8px 24px #0000002E",
          overflow: "hidden",
        },
        sheetStyle,
      ]}
    >
      <GestureDetector gesture={headerGesture}>
        <View
          accessible
          accessibilityRole="button"
          accessibilityLabel={label}
          accessibilityHint={
            collapsed
              ? "Shows the question"
              : heights.full - heights.half < 24
                ? "Collapses the question"
                : detent === "half"
                  ? "Expands the question; drag down to collapse it"
                  : "Collapses the question to half height"
          }
          accessibilityState={{ expanded: !collapsed }}
          accessibilityActions={[{ name: "expand", label: "Expand" }, { name: "collapse", label: "Collapse" }]}
          // The screen reader's default activate cycles like a tap; the
          // named actions step one detent, skipping a dead half/full pair.
          onAccessibilityTap={applyTap}
          onAccessibilityAction={(e) => {
            if (e.nativeEvent.actionName === "expand") settle(expandQuestionDetent(detent, heights));
            if (e.nativeEvent.actionName === "collapse") settle(collapseQuestionDetent(detent, heights));
          }}
          style={{ height: QUESTION_BAR_HEIGHT, paddingHorizontal: space.lg, justifyContent: "center" }}
        >
          <View style={{ alignSelf: "center", width: 36, height: 4, borderRadius: 2, backgroundColor: colors.line, marginBottom: space.xs }} />
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <AttentionDot />
            <T variant="subhead" style={{ flex: 1, fontWeight: "600" }} numberOfLines={1}>
              {label}
            </T>
            <Icon name={collapsed ? "chevron.up" : "chevron.down"} size={16} color={colors.secondary} />
          </View>
        </View>
      </GestureDetector>
      {Platform.OS === "android" ? <GestureDetector gesture={bodyGesture}>{body}</GestureDetector> : body}

    </Animated.View>
  );
}
