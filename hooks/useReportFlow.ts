import { draftDirectory } from '../lib/offlineIntake';
import { verifyResidentDraftOwner } from '../lib/portalAccess';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createLocationRequestTracker,
  distanceBetweenCoordinates,
  getCurrentGpsWithTimeout,
  getReportLocationAdjustmentLimit,
  hasForegroundLocationPermission,
  isLowConfidenceLocation,
  resolveReadableAddressWithTimeout,
  type GpsPosition,
  type ReadableAddress,
} from '../lib/location';
import type { IncidentType } from '../lib/incidentTypes';
import {
  MAX_PHOTOS,
  MAX_VIDEO_SECONDS,
  captureReportPhoto,
  captureReportVideo,
  deletePersistedReportMedia,
  totalVideoSeconds,
  type CapturedMedia,
} from '../lib/reportMedia';
import { enqueueResidentReport } from '../lib/reports';
import { discardCapture, getQueuedReport, trackCapture } from '../lib/reportQueue';
import { flushReportQueue, onReportQueueChange } from '../lib/reportQueueFlush';
import { fetchBarangays, type BarangayOption } from '../lib/barangays';
import { isOutsideCoverageError } from '../lib/edgeFunctionErrors';

// Resident review is explicit so nothing is submitted from the details form.
export type ReportStep =
  | 'location'
  | 'attachments'
  | 'details'
  | 'review'
  | 'success';
export type SyncStatus = 'syncing' | 'synced' | 'delayed' | 'failed';
export type DetailsValidationField =
  | 'incidentType'
  | 'incidentTypeOther'
  | 'barangay'
  | 'title'
  | 'description'
  | null;

// Progress checkpoints (deliberate jumps, not linear).
const PROGRESS = {
  firstAttachment: 25,
  bothAttachments: 38,
  detailsFilled: 65,
  locationConfirmed: 85,
  review: 100,
  submitted: 100,
} as const;

const MUNICIPALITY_LABEL = 'Minglanilla';

function attachmentsProgress(media: CapturedMedia[]): number {
  const hasPhoto = media.some((m) => m.type === 'photo');
  const hasVideo = media.some((m) => m.type === 'video');
  if (hasPhoto && hasVideo) return PROGRESS.bothAttachments;
  if (hasPhoto || hasVideo) return PROGRESS.firstAttachment;
  return 0;
}

function buildAddressFromBarangay(
  barangay: BarangayOption,
  municipality = MUNICIPALITY_LABEL,
): ReadableAddress {
  return {
    barangayId: barangay.id,
    barangay: barangay.name,
    municipality,
    label: `${barangay.name}, ${municipality}`,
  };
}

export function useReportFlow(active: boolean, ownerId: string, draftOnly = false) {
  const startedOffline = useRef(draftOnly);
  const offline = useRef(draftOnly);
  useEffect(() => {
    offline.current = draftOnly;
    if (draftOnly) startedOffline.current = true;
  }, [draftOnly]);
  const [step, setStep] = useState<ReportStep>('attachments');
  const [progress, setProgress] = useState(0);

  const [position, setPosition] = useState<GpsPosition | null>(null);
  const [devicePosition, setDevicePosition] = useState<GpsPosition | null>(null);
  const [address, setAddress] = useState<ReadableAddress | null>(null);
  const [locationError, setLocationError] = useState<string | null>(null);
  const [locationLoading, setLocationLoading] = useState(false);
  const [locationNeedsConfirmation, setLocationNeedsConfirmation] =
    useState(false);
  const [locationConfirmed, setLocationConfirmed] = useState(false);
  const [locationPickerVisible, setLocationPickerVisible] = useState(false);

  const [barangays, setBarangays] = useState<BarangayOption[]>([]);
  const [barangaysLoading, setBarangaysLoading] = useState(false);
  const [barangaysError, setBarangaysError] = useState<string | null>(null);
  const [selectedBarangayId, setSelectedBarangayIdState] = useState<
    string | null
  >(null);

  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [locationNote, setLocationNote] = useState('');
  const [showReporterName, setShowReporterName] = useState(true);
  const [showReporterAvatar, setShowReporterAvatar] = useState(true);
  const [allowExactLocation, setAllowExactLocation] = useState(true);
  const [incidentType, setIncidentTypeState] = useState<IncidentType | null>(null);
  const [incidentTypeOther, setIncidentTypeOther] = useState('');
  const [media, setMedia] = useState<CapturedMedia[]>([]);

  const [error, setError] = useState<string | null>(null);
  const [detailsValidationField, setDetailsValidationField] =
    useState<DetailsValidationField>(null);
  const [submitting, setSubmitting] = useState(false);
  const [queuedReportId, setQueuedReportId] = useState<string | null>(null);
  const [syncStatus, setSyncStatus] = useState<SyncStatus>('syncing');
  const [syncError, setSyncError] = useState<string | null>(null);
  const [syncCanRetry, setSyncCanRetry] = useState(true);
  const [outsideCoverage, setOutsideCoverage] = useState(false);

  const submitLock = useRef(false);
  const [locationRequests] = useState(createLocationRequestTracker);
  const [addressRequests] = useState(createLocationRequestTracker);
  const locationPermissionCheck = useRef<Promise<boolean> | null>(null);
  const locationFetchStarted = useRef(false);
  const locationStepEntry = useRef(0);
  // Keep a resident's manual barangay pick across GPS retries / pin moves.
  const barangayManuallySelected = useRef(false);
  const barangaysRef = useRef<BarangayOption[]>([]);

  const usedPhotoSlots = media.filter((m) => m.type === 'photo').length;
  const usedVideoSeconds = totalVideoSeconds(media);
  const canProceedAttachments =
    media.length >= 1 &&
    usedPhotoSlots <= MAX_PHOTOS &&
    usedVideoSeconds <= MAX_VIDEO_SECONDS;
  const maximumAdjustmentMeters = getReportLocationAdjustmentLimit(
    devicePosition?.accuracyMeters,
  );
  const movedDistanceMeters =
    devicePosition && position
      ? distanceBetweenCoordinates(devicePosition, position)
      : 0;

  const loadBarangays = useCallback(async () => {
    setBarangaysLoading(true);
    setBarangaysError(null);
    const local = offline.current ? await draftDirectory(ownerId) : null;
    const { barangays: options, error: loadError } = offline.current
      ? { barangays: local ?? [], error: local ? null : 'Reconnect to refresh the directory.' }
      : await fetchBarangays();
    setBarangaysLoading(false);

    if (loadError) {
      setBarangays([]);
      barangaysRef.current = [];
      setBarangaysError(loadError);
      return;
    }

    setBarangays(options);
    barangaysRef.current = options;
    setBarangaysError(null);
  }, [ownerId]);

  const applySuggestedBarangay = useCallback(
    (place: ReadableAddress | null) => {
      if (!place || offline.current || startedOffline.current) return;

      // Never overwrite a barangay the resident already chose by hand.
      if (barangayManuallySelected.current) return;

      setSelectedBarangayIdState(place.barangayId);
      setAddress(place);
    },
    [],
  );

  const fetchLocation = useCallback(
    async (forceFresh = false) => {
      // Background startup and step navigation can race; allow only one initial fix.
      if (locationFetchStarted.current && !forceFresh) return;
      locationFetchStarted.current = true;

      const requestGeneration = locationRequests.start();
      addressRequests.invalidate();
      setLocationLoading(true);
      setLocationError(null);
      setLocationNeedsConfirmation(false);
      setLocationConfirmed(false);
      setLocationPickerVisible(false);
      if (!barangayManuallySelected.current) {
        setSelectedBarangayIdState(null);
        setAddress(null);
      }

      const { position: gps, error: gpsError } =
        await getCurrentGpsWithTimeout(20_000, {
          reuseRecentFix: !forceFresh,
        });

      if (!locationRequests.isCurrent(requestGeneration)) return;

      setLocationLoading(false);

      if (!gps) {
        setPosition(null);
        setDevicePosition(null);
        setLocationError(gpsError ?? 'Could not get your location.');
        return;
      }

      setPosition(gps);
      // Device position stays separate and immutable for this report draft.
      setDevicePosition(gps);

      const needsConfirm = isLowConfidenceLocation(gps);
      setLocationNeedsConfirmation(needsConfirm);
      setLocationError(null);

      if (barangayManuallySelected.current) return;

      const addressRequest = addressRequests.start();
      const { address: place, error: addressError } =
        await resolveReadableAddressWithTimeout(gps);
      if (
        !locationRequests.isCurrent(requestGeneration) ||
        !addressRequests.isCurrent(addressRequest)
      ) {
        return;
      }

      applySuggestedBarangay(place);
      // Address resolution is only a suggestion; low-confidence UX owns the step.
      setLocationError(
        needsConfirm
          ? null
          : place || barangayManuallySelected.current
            ? null
            : addressError ?? gpsError,
      );
    },
    [
      addressRequests,
      applySuggestedBarangay,
      locationRequests,
    ],
  );

  const reset = useCallback(() => {
    locationRequests.invalidate();
    addressRequests.invalidate();
    locationPermissionCheck.current = null;
    locationFetchStarted.current = false;
    locationStepEntry.current += 1;
    setStep('attachments');
    setProgress(0);
    setPosition(null);
    setDevicePosition(null);
    setAddress(null);
    setLocationError(null);
    setLocationLoading(false);
    setLocationNeedsConfirmation(false);
    setLocationConfirmed(false);
    setLocationPickerVisible(false);
    setSelectedBarangayIdState(null);
    barangayManuallySelected.current = false;
    setTitle('');
    setDescription('');
    setLocationNote('');
    setShowReporterName(true);
    setShowReporterAvatar(true);
    setAllowExactLocation(true);
    setIncidentTypeState(null);
    setIncidentTypeOther('');
    setMedia([]);
    setError(null);
    setDetailsValidationField(null);
    setSubmitting(false);
    setQueuedReportId(null);
    setSyncStatus('syncing');
    setSyncError(null);
    setSyncCanRetry(true);
    setOutsideCoverage(false);
    submitLock.current = false;
  }, [addressRequests, locationRequests]);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const initializationTimer = setTimeout(() => {
      reset();
      void loadBarangays();
      const permissionCheck = hasForegroundLocationPermission();
      locationPermissionCheck.current = permissionCheck;
      void permissionCheck.then((permissionGranted) => {
        if (!cancelled && permissionGranted) void fetchLocation();
      });
    }, 0);
    return () => {
      cancelled = true;
      clearTimeout(initializationTimer);
      locationPermissionCheck.current = null;
      locationStepEntry.current += 1;
      locationRequests.invalidate();
      addressRequests.invalidate();
      barangayManuallySelected.current = false;
    };
  }, [
    active,
    addressRequests,
    fetchLocation,
    loadBarangays,
    locationRequests,
    reset,
  ]);

  const retryLocation = useCallback(() => {
    void fetchLocation(true);
  }, [fetchLocation]);

  const openLocationPicker = useCallback(() => {
    if (!position || !devicePosition) return;
    addressRequests.invalidate();
    setLocationPickerVisible(true);
  }, [addressRequests, devicePosition, position]);

  const closeLocationPicker = useCallback(() => {
    setLocationPickerVisible(false);
  }, []);

  const confirmManualPosition = useCallback(
    async (nextPosition: GpsPosition) => {
      if (!devicePosition) return;

      const adjustmentMeters = distanceBetweenCoordinates(
        devicePosition,
        nextPosition,
      );
      if (adjustmentMeters > maximumAdjustmentMeters) {
        setLocationError(
          `Keep the incident pin within ${Math.round(maximumAdjustmentMeters)} m of the verified device location.`,
        );
        return;
      }

      // Only the incident coordinate moves. GPS origin and accuracy stay intact.
      const confirmed: GpsPosition = {
        latitude: nextPosition.latitude,
        longitude: nextPosition.longitude,
        accuracyMeters: devicePosition.accuracyMeters,
      };

      setPosition(confirmed);
      setLocationConfirmed(false);
      setLocationPickerVisible(false);
      setLocationLoading(false);
      setLocationError(null);
      setProgress(PROGRESS.detailsFilled);

      const locationGeneration = locationRequests.start();
      if (!barangayManuallySelected.current) {
        setSelectedBarangayIdState(null);
        setAddress(null);
        const addressRequest = addressRequests.start();
        const { address: place } = await resolveReadableAddressWithTimeout(confirmed);
        if (
          !locationRequests.isCurrent(locationGeneration) ||
          !addressRequests.isCurrent(addressRequest)
        ) {
          return;
        }
        applySuggestedBarangay(place);
      }

    },
    [
      applySuggestedBarangay,
      addressRequests,
      devicePosition,
      locationRequests,
      maximumAdjustmentMeters,
    ],
  );

  const confirmLocation = useCallback(() => {
    if (!position || !devicePosition) {
      setLocationError('Capture a GPS location before continuing.');
      return;
    }

    if (movedDistanceMeters > maximumAdjustmentMeters) {
      setLocationError(
        `Keep the incident pin within ${Math.round(maximumAdjustmentMeters)} m of the verified device location.`,
      );
      return;
    }

    setLocationConfirmed(true);
    setLocationError(null);
    setProgress(PROGRESS.locationConfirmed);
    setStep('review');
  }, [devicePosition, maximumAdjustmentMeters, movedDistanceMeters, position]);

  const setSelectedBarangayId = useCallback((id: string) => {
    const match = barangaysRef.current.find((item) => item.id === id);
    if (!match) return;

    addressRequests.invalidate();
    barangayManuallySelected.current = true;
    setSelectedBarangayIdState(id);
    setAddress((prev) =>
      buildAddressFromBarangay(match, prev?.municipality ?? MUNICIPALITY_LABEL),
    );
    setDetailsValidationField(null);
    setError(null);
  }, [addressRequests]);

  const retryBarangays = useCallback(() => {
    void loadBarangays();
  }, [loadBarangays]);

  const reserveCapture = useCallback(async (item: CapturedMedia) => {
    if (offline.current && !(await draftDirectory(ownerId))) {
      throw new Error('Reconnect before saving new evidence.');
    }
    await trackCapture(ownerId, item);
  }, [ownerId]);

  const addPhoto = useCallback(async () => {
    setError(null);
    if (media.filter((m) => m.type === 'photo').length >= MAX_PHOTOS) {
      setError(`You can add up to ${MAX_PHOTOS} photos.`);
      return;
    }
    const { media: captured, error: captureError } = await captureReportPhoto(reserveCapture);
    if (captureError) {
      setError(captureError);
      return;
    }
    if (!captured) return;
    setMedia((prev) => {
      const next = [...prev, captured];
      setProgress((p) => Math.max(p, attachmentsProgress(next)));
      return next;
    });
  }, [media, reserveCapture]);

  const addVideo = useCallback(async () => {
    setError(null);
    const { media: captured, error: captureError } = await captureReportVideo(reserveCapture);
    if (captureError) {
      setError(captureError);
      return;
    }
    if (!captured) return;
    const duration = captured.durationSeconds ?? 0;
    if (totalVideoSeconds(media) + duration > MAX_VIDEO_SECONDS) {
      void discardCapture(ownerId, captured.id, deletePersistedReportMedia).catch(() => undefined);
      setError(`Videos must stay within ${MAX_VIDEO_SECONDS}s total.`);
      return;
    }
    setMedia((prev) => {
      const next = [...prev, captured];
      setProgress((p) => Math.max(p, attachmentsProgress(next)));
      return next;
    });
  }, [media, ownerId, reserveCapture]);

  const removeMedia = useCallback(
    (id: string) => {
      setError(null);
      const removedMedia = media.find((item) => item.id === id);
      if (removedMedia) void discardCapture(ownerId, id, deletePersistedReportMedia).catch(() => undefined);

      setMedia((previousMedia) => {
        const next = previousMedia.filter((item) => item.id !== id);
        setProgress(attachmentsProgress(next));
        return next;
      });
    },
    [media, ownerId],
  );

  const discardDraftMedia = useCallback(() => {
    media.forEach(item => void discardCapture(ownerId, item.id, deletePersistedReportMedia).catch(() => undefined));
  }, [media, ownerId]);

  const goToDetails = useCallback(() => {
    setError(null);
    if (!canProceedAttachments) {
      setError('Add at least one clear photo or video.');
      return;
    }
    setStep('details');
  }, [canProceedAttachments]);

  const setIncidentType = useCallback((value: IncidentType) => {
    setIncidentTypeState(value);
    if (value !== 'other') {
      setIncidentTypeOther('');
    }
    setDetailsValidationField(null);
    setError(null);
  }, []);

  const clearDetailsValidationError = useCallback(
    (field: Exclude<DetailsValidationField, null>) => {
      if (detailsValidationField !== field) return;
      setDetailsValidationField(null);
      setError(null);
    },
    [detailsValidationField],
  );

  const updateTitle = useCallback(
    (value: string) => {
      setTitle(value);
      clearDetailsValidationError('title');
    },
    [clearDetailsValidationError],
  );

  const updateDescription = useCallback(
    (value: string) => {
      setDescription(value);
      clearDetailsValidationError('description');
    },
    [clearDetailsValidationError],
  );

  const updateIncidentTypeOther = useCallback(
    (value: string) => {
      setIncidentTypeOther(value);
      clearDetailsValidationError('incidentTypeOther');
    },
    [clearDetailsValidationError],
  );

  const setDetailsValidationError = useCallback(
    (field: Exclude<DetailsValidationField, null>, message: string) => {
      setDetailsValidationField(field);
      setError(message);
    },
    [],
  );

  const validateDetails = useCallback((): boolean => {
    if (!incidentType) {
      setDetailsValidationError('incidentType', 'Select an incident type.');
      return false;
    }
    if (incidentType === 'other' && !incidentTypeOther.trim()) {
      setDetailsValidationError('incidentTypeOther', 'Specify the incident type.');
      return false;
    }
    if (!selectedBarangayId) {
      setDetailsValidationError(
        'barangay',
        barangaysError
          ? 'Barangay list could not load. Retry before continuing.'
          : 'Select a barangay before continuing.',
      );
      return false;
    }
    if (barangaysError || barangays.length === 0) {
      setDetailsValidationError(
        'barangay',
        'Barangay list could not load. Retry before continuing.',
      );
      return false;
    }
    if (!barangays.some((item) => item.id === selectedBarangayId)) {
      setDetailsValidationError(
        'barangay',
        'The selected barangay is no longer available. Please select again.',
      );
      return false;
    }
    if (!title.trim()) {
      setDetailsValidationError('title', 'Title is required.');
      return false;
    }
    if (!description.trim()) {
      setDetailsValidationError(
        'description',
        'Description of the report is required.',
      );
      return false;
    }
    return true;
  }, [
    barangays,
    barangaysError,
    description,
    incidentType,
    incidentTypeOther,
    selectedBarangayId,
    setDetailsValidationError,
    title,
  ]);

  const goToLocation = useCallback(() => {
    setError(null);
    if (!validateDetails()) return;
    setProgress(PROGRESS.detailsFilled);
    setStep('location');
    setLocationPickerVisible(false);
    const locationStepEntryId = locationStepEntry.current + 1;
    locationStepEntry.current = locationStepEntryId;
    if (!locationFetchStarted.current) setLocationLoading(true);

    // If permission was already granted, GPS is already loading in the background.
    // Otherwise, request it only when the resident reaches this step.
    void (async () => {
      const permissionCheck =
        locationPermissionCheck.current ?? hasForegroundLocationPermission();
      locationPermissionCheck.current = permissionCheck;
      await permissionCheck;
      if (locationStepEntry.current !== locationStepEntryId) return;
      if (!locationFetchStarted.current) void fetchLocation();
    })();
  }, [fetchLocation, validateDetails]);

  const goBack = useCallback(() => {
    setError(null);
    if (step === 'review') {
      setStep('location');
      setProgress(PROGRESS.locationConfirmed);
      return;
    }
    if (step === 'location') {
      locationStepEntry.current += 1;
      if (!locationFetchStarted.current) setLocationLoading(false);
      setLocationPickerVisible(false);
      setStep('details');
      setProgress(PROGRESS.detailsFilled);
      return;
    }
    if (step === 'details') {
      setStep('attachments');
      setProgress(attachmentsProgress(media));
    }
  }, [step, media]);

  const editLocation = useCallback(() => {
    setError(null);
    setLocationConfirmed(false);
    setStep('location');
    setProgress(PROGRESS.detailsFilled);
  }, []);

  const editEvidence = useCallback(() => {
    setError(null);
    setStep('attachments');
    setProgress(attachmentsProgress(media));
  }, [media]);

  const editDetails = useCallback(() => {
    setError(null);
    setStep('details');
  }, []);

  // Details progress is derived directly so typing does not require an effect-driven render.
  const visibleProgress =
    step === 'details'
      ? incidentType && title.trim() && description.trim()
        ? PROGRESS.detailsFilled
        : PROGRESS.bothAttachments
      : step === 'review'
        ? PROGRESS.review
      : progress;

  const submit = useCallback(async () => {
    if (submitLock.current) return;
    if (!position || !devicePosition) {
      setError('Capture and confirm a GPS location before sending.');
      return;
    }
    if (!locationConfirmed) {
      setLocationError('Confirm the incident location before sending.');
      setStep('location');
      return;
    }
    if (movedDistanceMeters > maximumAdjustmentMeters) {
      setError(
        `The incident pin must stay within ${Math.round(maximumAdjustmentMeters)} m of the verified device location.`,
      );
      return;
    }
    if (!validateDetails() || !selectedBarangayId || !incidentType) return;
    const draftRoute = draftOnly && barangayManuallySelected.current
      ? barangaysRef.current.find(row => row.id === selectedBarangayId)?.name : undefined;
    if (draftOnly && !draftRoute) {
      setError('Select the barangay for this draft.');
      setStep('details');
      return;
    }
    submitLock.current = true;
    setSubmitting(true);
    setError(null);

    if (draftOnly && !(await draftDirectory(ownerId))?.some(row =>
      row.id === selectedBarangayId && row.name === draftRoute)) {
      setError('Reconnect to verify access and refresh the directory.');
      setSubmitting(false);
      submitLock.current = false;
      return;
    }
    if (!draftOnly && startedOffline.current) {
      const fresh = await fetchBarangays({ force: true }).catch(() => null);
      const verified = await verifyResidentDraftOwner(ownerId);
      const selected = barangaysRef.current.find(row => row.id === selectedBarangayId);
      if (!verified || !fresh || fresh.error || !selected || !barangayManuallySelected.current ||
        !fresh.barangays.some(row => row.id === selected.id && row.name === selected.name)) {
        if (fresh && !fresh.error) {
          setBarangays(fresh.barangays);
          barangaysRef.current = fresh.barangays;
          setSelectedBarangayIdState(null);
          setStep('details');
        }
        setError('Check your connection and select a current barangay before sending.');
        setSubmitting(false);
        submitLock.current = false;
        return;
      }
    }
    const { reportId, error: submitError } = await enqueueResidentReport(ownerId, {
      title,
      description,
      position,
      devicePosition,
      addressText: address?.label,
      locationNote,
      incidentType,
      incidentTypeOther:
        incidentType === 'other' ? incidentTypeOther : undefined,
      media,
      barangayId: selectedBarangayId,
      showReporterName,
      showReporterAvatar,
      allowExactLocation,
    }, draftRoute);

    setSubmitting(false);

    if (submitError || !reportId) {
      submitLock.current = false;
      setError(submitError ?? 'Could not save your report.');
      return;
    }

    if (draftRoute) {
      reset();
      setError('Draft saved on this device. Reconnect to review and send.');
      return;
    }
    setQueuedReportId(reportId);
    setSyncStatus('syncing');
    setSyncError(null);
    setSyncCanRetry(true);
    setProgress(PROGRESS.submitted);
    setStep('success');
  }, [
    ownerId,
    draftOnly,
    reset,
    title,
    description,
    position,
    devicePosition,
    locationConfirmed,
    address,
    locationNote,
    showReporterName,
    showReporterAvatar,
    allowExactLocation,
    incidentType,
    incidentTypeOther,
    media,
    selectedBarangayId,
    maximumAdjustmentMeters,
    movedDistanceMeters,
    validateDetails,
  ]);

  useEffect(() => {
    if (step !== 'success' || !queuedReportId) return;

    let cancelled = false;
    let generation = 0;
    const check = async () => {
      const request = ++generation;
      const queued = await getQueuedReport(ownerId, queuedReportId, { strict: true }).catch(() => undefined);
      if (cancelled || request !== generation) return;
      if (queued === undefined) {
        setSyncStatus('failed');
        setSyncError('Saved reports are unavailable. Retry to check delivery.');
        setSyncCanRetry(true);
        return;
      }
      if (!queued) {
        // Missing local state is not proof that Supabase received the report.
        setSyncStatus('failed');
        setSyncError('We could not confirm this report was sent.');
        setSyncCanRetry(false);
        return;
      }

      if (queued.status === 'synced') {
        setSyncStatus('synced');
        setSyncError(null);
        setSyncCanRetry(false);
        return;
      }

      if (isOutsideCoverageError(queued.terminalErrorCode)) {
        setOutsideCoverage(true);
        setSyncStatus('failed');
        setSyncError(queued.lastError ?? 'This location is outside DisasterLink coverage.');
        setSyncCanRetry(false);
        return;
      }

      if (queued.lastError) {
        setSyncStatus('failed');
        setSyncError(queued.lastError);
        setSyncCanRetry(true);
        return;
      }

      if (queued.deliveryDelayedAt) {
        setSyncStatus('delayed');
        setSyncError(null);
        setSyncCanRetry(true);
        return;
      }

      setSyncStatus('syncing');
      setSyncError(null);
      setSyncCanRetry(true);
    };
    void check();
    const unsub = onReportQueueChange(check);
    return () => {
      cancelled = true;
      unsub();
    };
  }, [step, queuedReportId, ownerId]);

  const retrySync = useCallback(() => {
    if (!queuedReportId || !syncCanRetry || outsideCoverage) return;
    setSyncStatus('syncing');
    setSyncError(null);
    setSyncCanRetry(true);
    void flushReportQueue(ownerId, queuedReportId);
  }, [queuedReportId, syncCanRetry, outsideCoverage, ownerId]);

  return {
    step,
    progress: visibleProgress,
    // location
    position,
    devicePosition,
    address,
    locationError,
    locationLoading,
    locationNeedsConfirmation,
    locationConfirmed,
    locationPickerVisible,
    retryLocation,
    openLocationPicker,
    closeLocationPicker,
    confirmManualPosition,
    confirmLocation,
    maximumAdjustmentMeters,
    movedDistanceMeters,
    // barangay
    barangays,
    barangaysLoading,
    barangaysError,
    selectedBarangayId,
    setSelectedBarangayId,
    retryBarangays,
    // attachments
    media,
    usedPhotoSlots,
    usedVideoSeconds,
    addPhoto,
    addVideo,
    removeMedia,
    discardDraftMedia,
    canProceedAttachments,
    goToDetails,
    editEvidence,
    // details
    title,
    setTitle: updateTitle,
    description,
    setDescription: updateDescription,
    locationNote,
    setLocationNote,
    showReporterName,
    setShowReporterName,
    showReporterAvatar,
    setShowReporterAvatar,
    allowExactLocation,
    setAllowExactLocation,
    incidentType,
    setIncidentType,
    incidentTypeOther,
    setIncidentTypeOther: updateIncidentTypeOther,
    detailsValidationField,
    goToLocation,
    editDetails,
    editLocation,
    // shared
    error,
    submitting,
    goBack,
    submit,
    reset,
    // success
    syncStatus,
    syncError,
    syncCanRetry,
    outsideCoverage,
    retrySync,
    queuedReportId,
    maxPhotos: MAX_PHOTOS,
    maxVideoSeconds: MAX_VIDEO_SECONDS,
  };
}
