import {
  ActionIcon,
  Alert,
  Box,
  Button,
  FileButton,
  Group,
  Loader,
  Modal,
  Progress,
  Stack,
  Text,
} from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { notifications } from "@mantine/notifications";
import { IconPhoto, IconUpload, IconX } from "@tabler/icons-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import Lightbox from "yet-another-react-lightbox";
import Counter from "yet-another-react-lightbox/plugins/counter";
import Zoom from "yet-another-react-lightbox/plugins/zoom";
import "yet-another-react-lightbox/styles.css";
import "yet-another-react-lightbox/plugins/counter.css";

import {
  recognizeScoreImages,
  submitRecognizedScores,
  type OcrRecognitionProgress,
} from "../../api/scoreOcr";
import { useAuth } from "../../providers/AuthContext";
import type { MusicRow } from "../../types/music";
import { SyncStatusSummary } from "../../components/SyncStatusSummary";
import { recordAnalyticsEvent } from "../../utils/observability";
import { ScoreOcrResultEditor } from "./ScoreOcrResultEditor";
import {
  buildManualScoreUpdates,
  buildScoreOcrDrafts,
  type ScoreOcrDraft,
} from "./scoreOcrModel";
import {
  compressScoreOcrImage,
  createScoreOcrPreviewUrl,
  revokeScoreOcrPreviewUrls,
} from "./scoreOcrImage";
import classes from "./ScoreOcrImport.module.css";

const ACCEPTED_IMAGES = "image/jpeg,image/png,image/webp";
const MAX_IMAGES = 20;
const LIGHTBOX_PLUGINS = [Zoom, Counter];

type ScoreOcrImportProps = {
  musics: readonly MusicRow[];
  disabled?: boolean;
  onImported: () => void | Promise<void>;
};

type LightboxSlide = { src: string; alt: string };

function ScoreImageLightbox({
  index,
  slides,
  onClose,
}: {
  index: number | null;
  slides: LightboxSlide[];
  onClose: () => void;
}) {
  return (
    <Lightbox
      open={index !== null && slides.length > 0}
      close={onClose}
      index={index ?? 0}
      slides={slides}
      plugins={LIGHTBOX_PLUGINS}
      carousel={{ finite: true }}
      controller={{ closeOnBackdropClick: true }}
      zoom={{
        maxZoomPixelRatio: 5,
        scrollToZoom: true,
        pinchZoomV4: true,
      }}
      render={
        slides.length > 1
          ? undefined
          : { buttonPrev: () => null, buttonNext: () => null }
      }
      labels={{
        Close: "关闭",
        Next: "下一张",
        Previous: "上一张",
        "Zoom in": "放大",
        "Zoom out": "缩小",
      }}
    />
  );
}

function formatOcrSummaryText(
  recognizing: boolean,
  progress: OcrRecognitionProgress | null,
  fileCount: number,
): string | null {
  if (!recognizing) {
    return null;
  }
  if (progress) {
    return `正在识别 (${progress.completedImages}/${progress.totalImages})`;
  }
  return `正在识别 ${fileCount} 张结算截图`;
}

function OcrUploadSummary({
  recognizing,
  summaryText,
  unavailable,
  imageResetRef,
  onSelect,
}: {
  recognizing: boolean;
  summaryText: string | null;
  unavailable: boolean;
  imageResetRef: RefObject<(() => void) | null>;
  onSelect: (selected: File[]) => void;
}) {
  return (
    <SyncStatusSummary
      color={recognizing ? "blue" : "gray"}
      label={recognizing ? "识别中" : "等待上传"}
      text={summaryText}
      state={recognizing ? "loading" : "idle"}
      idleIcon={<IconPhoto size={22} />}
      action={
        <FileButton
          onChange={onSelect}
          accept={ACCEPTED_IMAGES}
          multiple
          resetRef={imageResetRef}
        >
          {(props) => (
            <Button
              {...props}
              variant="outline"
              disabled={unavailable}
              w={{ base: "100%", xs: "auto" }}
              styles={{ root: { flexShrink: 0 } }}
            >
              选择成绩图
            </Button>
          )}
        </FileButton>
      }
    />
  );
}

function OcrProgressBanner({
  progress,
  fileCount,
}: {
  progress: OcrRecognitionProgress | null;
  fileCount: number;
}) {
  const label = progress
    ? progress.status === "queued" && progress.completedImages === 0
      ? `已入队，等待识别 ${progress.totalImages} 张图片…`
      : `正在识别成绩图 (${progress.completedImages} / ${progress.totalImages})…`
    : `正在上传并识别 ${fileCount} 张图片…`;

  return (
    <Stack align="center" gap="sm" py="xl">
      <Group justify="center" gap="sm">
        <Loader size="sm" />
        <Text>{label}</Text>
      </Group>
      {progress && progress.totalImages > 0 ? (
        <Progress
          value={Math.round(
            (progress.completedImages / progress.totalImages) * 100,
          )}
          animated
          w="100%"
          maw={360}
        />
      ) : null}
    </Stack>
  );
}

function OcrModalFooter({
  saving,
  recognizing,
  hasDrafts,
  onCancel,
  onSubmit,
}: {
  saving: boolean;
  recognizing: boolean;
  hasDrafts: boolean;
  onCancel: () => void;
  onSubmit: () => void;
}) {
  return (
    <Group className={classes.modalFooter} justify="flex-end">
      <Group className={classes.footerActions} gap="sm">
        <Button variant="default" onClick={onCancel} disabled={saving}>
          取消
        </Button>
        <Button
          leftSection={<IconUpload size={16} />}
          onClick={onSubmit}
          loading={saving}
          disabled={recognizing || !hasDrafts}
        >
          更新
        </Button>
      </Group>
    </Group>
  );
}

export function ScoreOcrImport({
  musics,
  disabled = false,
  onImported,
}: ScoreOcrImportProps) {
  const { token, offline } = useAuth();
  const fullScreen = useMediaQuery("(max-width: 48em)");
  const [opened, setOpened] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [previewUrls, setPreviewUrls] = useState<string[]>([]);
  const [drafts, setDrafts] = useState<ScoreOcrDraft[]>([]);
  const [recognizing, setRecognizing] = useState(false);
  const [progress, setProgress] = useState<OcrRecognitionProgress | null>(null);
  const [saving, setSaving] = useState(false);
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [validationErrors, setValidationErrors] = useState<
    Record<string, string>
  >({});
  const recognitionAbort = useRef<AbortController | null>(null);
  const imageResetRef = useRef<() => void>(null);
  const previewUrlsRef = useRef<string[]>([]);

  const musicMap = useMemo(
    () => new Map(musics.map((music) => [music.id, music])),
    [musics],
  );
  const lightboxSlides = useMemo(
    () =>
      previewUrls.map((src, index) => ({
        src,
        alt: files[index]?.name ?? `结算图 ${index + 1}`,
      })),
    [files, previewUrls],
  );

  const releasePreviewUrls = useCallback(() => {
    revokeScoreOcrPreviewUrls(previewUrlsRef.current);
    previewUrlsRef.current = [];
  }, []);

  useEffect(() => () => {
    recognitionAbort.current?.abort();
    releasePreviewUrls();
  }, [releasePreviewUrls]);

  const reset = useCallback(() => {
    recognitionAbort.current?.abort();
    recognitionAbort.current = null;
    setOpened(false);
    setFiles([]);
    releasePreviewUrls();
    setPreviewUrls([]);
    setDrafts([]);
    setError(null);
    setValidationErrors({});
    setRecognizing(false);
    setProgress(null);
    setSaving(false);
    setLightboxIndex(null);
    imageResetRef.current?.();
  }, [releasePreviewUrls]);

  const beginRecognition = useCallback(
    async (chosen: readonly File[]) => {
      if (!token || offline) {
        return;
      }
      const selected = chosen.slice(0, MAX_IMAGES);
      releasePreviewUrls();
      setFiles(selected);
      setPreviewUrls([]);
      setLightboxIndex(null);
      setDrafts([]);
      setError(
        chosen.length > MAX_IMAGES
          ? `一次最多识别 ${MAX_IMAGES} 张，已选择前 ${MAX_IMAGES} 张`
          : null,
      );
      setValidationErrors({});
      setOpened(true);
      setRecognizing(true);
      setProgress(null);
      recognitionAbort.current?.abort();
      const controller = new AbortController();
      recognitionAbort.current = controller;
      try {
        const uploadFiles: File[] = [];
        for (const file of selected) {
          uploadFiles.push(await compressScoreOcrImage(file));
          if (controller.signal.aborted) {
            return;
          }
        }
        setFiles(uploadFiles);
        void Promise.all(uploadFiles.map(createScoreOcrPreviewUrl)).then((urls) => {
          if (controller.signal.aborted) {
            revokeScoreOcrPreviewUrls(urls);
            return;
          }
          releasePreviewUrls();
          previewUrlsRef.current = urls;
          setPreviewUrls(urls);
        }).catch(() => {
          if (!controller.signal.aborted) {
            setPreviewUrls([]);
          }
        });
        const response = await recognizeScoreImages({
          token,
          files: uploadFiles,
          signal: controller.signal,
          onProgress: (nextProgress) => {
            if (!controller.signal.aborted) {
              setProgress(nextProgress);
            }
          },
        });
        if (!controller.signal.aborted) {
          setDrafts(buildScoreOcrDrafts(response.results, musics));
          recordAnalyticsEvent("ocr_scan", { outcome: "success", imageCount: uploadFiles.length, resultCount: response.results.length });
        }
      } catch (recognitionError) {
        if (!controller.signal.aborted) {
          recordAnalyticsEvent("ocr_scan", { outcome: "failed", imageCount: selected.length });
          setError(
            recognitionError instanceof Error
              ? recognitionError.message
              : String(recognitionError),
          );
        }
      } finally {
        if (recognitionAbort.current === controller) {
          recognitionAbort.current = null;
          setRecognizing(false);
          setProgress(null);
        }
      }
    },
    [musics, offline, releasePreviewUrls, token],
  );

  const updateDraft = useCallback(
    (id: string, patch: Partial<ScoreOcrDraft>) => {
      setDrafts((current) =>
        current.map((draft) =>
          draft.id === id ? { ...draft, ...patch } : draft,
        ),
      );
      setValidationErrors((current) => {
        if (!(id in current)) {
          return current;
        }
        const next = { ...current };
        delete next[id];
        return next;
      });
    },
    [],
  );

  const submit = useCallback(async () => {
    if (!token) {
      return;
    }
    const result = buildManualScoreUpdates(drafts, musics);
    if (result.errors.length) {
      setValidationErrors(
        Object.fromEntries(
          result.errors.map((item) => [item.id, item.message]),
        ),
      );
      setError("请检查标红的识别结果");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const response = await submitRecognizedScores({
        token,
        scores: result.scores,
      });
      recordAnalyticsEvent("ocr_submit", { submittedCount: response.submittedChartCount, changedCount: response.changedChartCount });
      notifications.show({
        title: "成绩已更新",
        message: `已提交 ${response.submittedChartCount} 条成绩，更新 ${response.changedChartCount} 条`,
        color: "green",
      });
      await onImported();
      reset();
    } catch (submitError) {
      setError(
        submitError instanceof Error
          ? submitError.message
          : String(submitError),
      );
    } finally {
      setSaving(false);
    }
  }, [drafts, musics, onImported, reset, token]);

  const unavailable = disabled || offline || !token;
  const summaryText = formatOcrSummaryText(recognizing, progress, files.length);

  return (
    <>
      <OcrUploadSummary
        recognizing={recognizing}
        summaryText={summaryText}
        unavailable={unavailable}
        imageResetRef={imageResetRef}
        onSelect={(selected) => void beginRecognition(selected)}
      />

      <Modal.Root
        opened={opened}
        onClose={reset}
        fullScreen={fullScreen}
        centered={!fullScreen}
        lockScroll
        trapFocus={lightboxIndex === null}
        size="xl"
        classNames={{
          inner: `${classes.modalInner} msh-safe-modal-inner`,
          content: `${classes.modalContent} msh-safe-modal-content`,
          header: classes.modalHeader,
          body: classes.modalBody,
        }}
        transitionProps={{
          transition: fullScreen ? "slide-up" : "fade-up",
          duration: 180,
          timingFunction: "cubic-bezier(0.22, 1, 0.36, 1)",
        }}
        closeOnClickOutside={lightboxIndex === null && !recognizing && !saving}
        closeOnEscape={lightboxIndex === null && !recognizing && !saving}
      >
        <Modal.Overlay
          backgroundOpacity={fullScreen ? 0 : 0.55}
          blur={fullScreen ? 0 : 3}
        />
        <Modal.Content>
          <Modal.Header>
            <Modal.Title>
              <Text fw={700}>成绩图识别</Text>
            </Modal.Title>
            <ActionIcon
              variant="subtle"
              color="gray"
              onClick={reset}
              disabled={saving}
              aria-label="关闭"
            >
              <IconX size={18} />
            </ActionIcon>
          </Modal.Header>
          <Modal.Body>
            <Box className={classes.modalScroll}>
              <Stack gap="md">
                {error ? <Alert color="red">{error}</Alert> : null}
                {recognizing ? (
                  <OcrProgressBanner
                    progress={progress}
                    fileCount={files.length}
                  />
                ) : null}
                {drafts.map((draft, index) => (
                  <ScoreOcrResultEditor
                    key={draft.id}
                    draft={draft}
                    previewIndex={index}
                    previewUrl={previewUrls[index]}
                    musicMap={musicMap}
                    validationError={validationErrors[draft.id]}
                    onChange={updateDraft}
                    onPreview={setLightboxIndex}
                  />
                ))}
              </Stack>
            </Box>
            <OcrModalFooter
              saving={saving}
              recognizing={recognizing}
              hasDrafts={drafts.length > 0}
              onCancel={reset}
              onSubmit={() => void submit()}
            />
          </Modal.Body>
        </Modal.Content>
      </Modal.Root>

      <ScoreImageLightbox
        index={lightboxIndex}
        slides={lightboxSlides}
        onClose={() => setLightboxIndex(null)}
      />
    </>
  );
}
