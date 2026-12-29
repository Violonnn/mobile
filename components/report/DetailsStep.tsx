import React, { useEffect, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  Platform,
  View,
  Text,
  TextInput,
  TouchableOpacity,
  ActivityIndicator,
  type TextInputInstance,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { reportStyles as styles, reportColors } from '../../styles/screens/report.styles';
import { useAccessibilityLayout } from '../../hooks/useAccessibilityLayout';
import StatusText from '../ui/StatusText';
import type { DetailsValidationField } from '../../hooks/useReportFlow';
import type { ReadableAddress } from '../../lib/location';
import type { BarangayOption } from '../../lib/barangays';
import {
  INCIDENT_TYPE_OPTIONS,
  type IncidentType,
} from '../../lib/incidentTypes';

const RESIDENT_SHORT_TITLE_MAX_LENGTH = 60;
const RESIDENT_OTHER_INCIDENT_MAX_LENGTH = 80;
const RESIDENT_LANDMARK_MAX_LENGTH = 160;

type ResidentCharacterField = 'otherIncident' | 'title' | 'landmark';

type ResidentCharacterCountProps = {
  visible: boolean;
  value: string;
  maximum: number;
};

function ResidentCharacterCount({
  visible,
  value,
  maximum,
}: ResidentCharacterCountProps) {
  if (!visible) return null;

  const hasReachedLimit = value.length >= maximum;

  return (
    <Text
      style={[
        styles.residentCharacterCount,
        hasReachedLimit && styles.residentCharacterCountAtLimit,
      ]}
    >
      {value.length}/{maximum} characters
    </Text>
  );
}

type Props = {
  title: string;
  onChangeTitle: (v: string) => void;
  description: string;
  onChangeDescription: (v: string) => void;
  locationNote: string;
  onChangeLocationNote: (v: string) => void;
  incidentType: IncidentType | null;
  onChangeIncidentType: (value: IncidentType) => void;
  incidentTypeOther: string;
  onChangeIncidentTypeOther: (value: string) => void;
  address: ReadableAddress | null;
  barangays: BarangayOption[];
  barangaysLoading: boolean;
  barangaysError: string | null;
  selectedBarangayId: string | null;
  onSelectBarangay: (id: string) => void;
  onOpenBarangayPicker?: () => void;
  /** Officials with a barangay assignment cannot change the report scope. */
  barangaySelectionLocked?: boolean;
  barangayLockMessage?: string;
  onRetryBarangays: () => void;
  locationConfirmed: boolean;
  error: string | null;
  validationField?: DetailsValidationField;
  submitting: boolean;
  onBack: () => void;
  onSubmit: () => void;
  submitLabel?: string;
  residentLayout?: boolean;
};

export default function DetailsStep({
  title,
  onChangeTitle,
  description,
  onChangeDescription,
  locationNote,
  onChangeLocationNote,
  incidentType,
  onChangeIncidentType,
  incidentTypeOther,
  onChangeIncidentTypeOther,
  address,
  barangays,
  barangaysLoading,
  barangaysError,
  selectedBarangayId,
  onSelectBarangay,
  onOpenBarangayPicker,
  barangaySelectionLocked = false,
  barangayLockMessage,
  onRetryBarangays,
  locationConfirmed,
  error,
  validationField = null,
  submitting,
  onBack,
  onSubmit,
  submitLabel = 'Review report',
  residentLayout = false,
}: Props) {
  const { isLargeText } = useAccessibilityLayout();
  const [activeCharacterField, setActiveCharacterField] =
    useState<ResidentCharacterField | null>(null);
  const firstTypeRef = useRef<React.ComponentRef<typeof TouchableOpacity>>(null);
  const barangayRef = useRef<React.ComponentRef<typeof TouchableOpacity>>(null);
  const otherTypeRef = useRef<TextInputInstance>(null);
  const titleRef = useRef<TextInputInstance>(null);
  const descriptionRef = useRef<TextInputInstance>(null);

  useEffect(() => {
    if (!residentLayout || !validationField) return;
    const input = {
      incidentTypeOther: otherTypeRef.current,
      title: titleRef.current,
      description: descriptionRef.current,
    };
    if (validationField === 'incidentType' || validationField === 'barangay') {
      const control = (validationField === 'incidentType' ? firstTypeRef : barangayRef).current;
      if (!control) return;
      if (Platform.OS === 'web') control.focus();
      else AccessibilityInfo.sendAccessibilityEvent(control, 'focus');
    } else {
      input[validationField]?.focus();
    }
  }, [residentLayout, validationField]);

  const showCharacterCount = (field: ResidentCharacterField) => {
    setActiveCharacterField(field);
  };

  const hideCharacterCount = (field: ResidentCharacterField) => {
    setActiveCharacterField((activeField) =>
      activeField === field ? null : activeField,
    );
  };

  const selectedBarangayName = barangays.find(
    (barangay) => barangay.id === selectedBarangayId,
  )?.name;

  if (residentLayout) {
    return (
      <View style={styles.stepContent}>
        {onBack ? (
          <TouchableOpacity
            style={styles.residentStepBack}
            onPress={onBack}
            accessibilityRole="button"
            accessibilityLabel="Back to evidence"
          >
            <Ionicons name="chevron-back" size={18} color={reportColors.primary} />
            <Text style={styles.residentStepBackText}>Back to evidence</Text>
          </TouchableOpacity>
        ) : null}
        <Text style={styles.residentStepTitle}>Tell responders what{`\n`}happened</Text>
        <Text style={styles.residentStepSubtitle}>
          Short, clear details are easier to act on.
        </Text>

        <Text style={styles.residentFieldLabel}>Incident type</Text>
        <View
          style={[
            styles.residentIncidentTypeGrid,
            validationField === 'incidentType' && styles.residentIncidentTypeGridError,
            isLargeText && styles.residentIncidentTypeGridLargeText,
          ]}
        >
          {INCIDENT_TYPE_OPTIONS.map((option, index) => {
            const selected = incidentType === option.value;
            return (
              <TouchableOpacity
                ref={index === 0 ? firstTypeRef : undefined}
                key={option.value}
                style={[
                  styles.residentIncidentTypeOption,
                  selected && styles.residentIncidentTypeOptionSelected,
                  isLargeText && styles.residentIncidentTypeOptionLargeText,
                ]}
                onPress={() => onChangeIncidentType(option.value)}
                disabled={submitting}
                accessibilityRole="button"
                accessibilityState={{ selected, disabled: submitting }}
                accessibilityLabel={`Incident type ${option.label}`}
              >
                <Ionicons
                  name={option.icon}
                  size={21}
                  color={selected ? reportColors.white : reportColors.primary}
                />
                <Text
                  style={[
                    styles.residentIncidentTypeText,
                    selected && styles.residentIncidentTypeTextSelected,
                    isLargeText && styles.residentIncidentTypeTextLargeText,
                  ]}
                >
                  {option.label}
                </Text>
              </TouchableOpacity>
            );
          })}
        </View>

        {incidentType === 'other' ? (
          <>
            <Text style={styles.residentFieldLabel}>Specify incident type</Text>
            <TextInput
              ref={otherTypeRef}
              accessibilityLabel="Specify incident type"
              aria-invalid={validationField === 'incidentTypeOther'}
              style={[
                styles.residentInput,
                validationField === 'incidentTypeOther' && styles.residentInputError,
              ]}
              value={incidentTypeOther}
              onChangeText={onChangeIncidentTypeOther}
              placeholder="e.g. fallen electrical post"
              placeholderTextColor={reportColors.textLight}
              maxLength={RESIDENT_OTHER_INCIDENT_MAX_LENGTH}
              onFocus={() => showCharacterCount('otherIncident')}
              onBlur={() => hideCharacterCount('otherIncident')}
              editable={!submitting}
            />
            <ResidentCharacterCount
              visible={activeCharacterField === 'otherIncident'}
              value={incidentTypeOther}
              maximum={RESIDENT_OTHER_INCIDENT_MAX_LENGTH}
            />
          </>
        ) : null}

        <Text style={styles.residentFieldLabel}>Short title</Text>
        <TextInput
          ref={titleRef}
          accessibilityLabel="Short title"
          aria-invalid={validationField === 'title'}
          style={[
            styles.residentInput,
            validationField === 'title' && styles.residentInputError,
          ]}
          value={title}
          onChangeText={onChangeTitle}
          placeholder="What happened?"
          placeholderTextColor={reportColors.textLight}
          maxLength={RESIDENT_SHORT_TITLE_MAX_LENGTH}
          onFocus={() => showCharacterCount('title')}
          onBlur={() => hideCharacterCount('title')}
          editable={!submitting}
        />
        <ResidentCharacterCount
          visible={activeCharacterField === 'title'}
          value={title}
          maximum={RESIDENT_SHORT_TITLE_MAX_LENGTH}
        />

        <Text style={styles.residentFieldLabel}>Description</Text>
        <TextInput
          ref={descriptionRef}
          accessibilityLabel="Description"
          aria-invalid={validationField === 'description'}
          style={[
            styles.residentInput,
            styles.residentTextArea,
            validationField === 'description' && styles.residentInputError,
          ]}
          value={description}
          onChangeText={onChangeDescription}
          placeholder="Describe what responders should know"
          placeholderTextColor={reportColors.textLight}
          maxLength={2000}
          multiline
          textAlignVertical="top"
          editable={!submitting}
        />

        <Text style={styles.residentFieldLabel}>
          Nearby landmark <Text style={styles.residentOptionalText}>· optional</Text>
        </Text>
        <TextInput
          accessibilityLabel="Nearby landmark, optional"
          style={styles.residentInput}
          value={locationNote}
          onChangeText={onChangeLocationNote}
          placeholder="e.g. Shell Mobility, National Highway"
          placeholderTextColor={reportColors.textLight}
          maxLength={RESIDENT_LANDMARK_MAX_LENGTH}
          onFocus={() => showCharacterCount('landmark')}
          onBlur={() => hideCharacterCount('landmark')}
          editable={!submitting}
        />
        <ResidentCharacterCount
          visible={activeCharacterField === 'landmark'}
          value={locationNote}
          maximum={RESIDENT_LANDMARK_MAX_LENGTH}
        />

        {barangaysLoading || barangaysError ? (
          <View style={styles.residentBarangayState}>
            {barangaysLoading ? (
              <ActivityIndicator size="small" color={reportColors.primary} />
            ) : (
              <Ionicons name="alert-circle-outline" size={18} color={reportColors.accent} />
            )}
            <Text style={styles.residentBarangayStateText}>
              {barangaysLoading
                ? 'Loading barangays…'
                : barangaysError ?? 'A response area could not be confirmed.'}
            </Text>
            {!barangaysLoading ? (
              <TouchableOpacity ref={barangayRef} onPress={onRetryBarangays} accessibilityRole="button">
                <Text style={styles.residentRetryText}>Retry</Text>
              </TouchableOpacity>
            ) : null}
          </View>
        ) : null}

        {!barangaysLoading && !barangaysError ? (
          <View style={[styles.residentBarangayState, styles.residentBarangaySelection]}>
            <Ionicons name="location-outline" size={18} color={reportColors.primary} />
            <Text style={styles.residentBarangayStateText}>
              {selectedBarangayName ?? 'Select the incident barangay'}
            </Text>
            {onOpenBarangayPicker ? (
              <TouchableOpacity
                ref={barangayRef}
                testID="resident-select-barangay"
                onPress={onOpenBarangayPicker}
                disabled={submitting || barangays.length === 0}
                accessibilityRole="button"
                accessibilityState={{ disabled: submitting || barangays.length === 0 }}
                accessibilityLabel={selectedBarangayName ? 'Change incident barangay' : 'Select incident barangay'}
              >
                <Text style={styles.residentBarangayActionText}>
                  {selectedBarangayName ? 'Change' : 'Select'}
                </Text>
              </TouchableOpacity>
            ) : null}
          </View>
        ) : null}

        {error ? <StatusText style={styles.errorText}>{error}</StatusText> : null}

        <TouchableOpacity
          style={[
            styles.primaryButton,
            styles.residentPrimaryButton,
            submitting && styles.primaryButtonDisabled,
          ]}
          onPress={onSubmit}
          disabled={submitting}
          accessibilityRole="button"
          accessibilityLabel={submitLabel}
        >
          {submitting ? (
            <ActivityIndicator color={reportColors.white} />
          ) : (
            <Text style={styles.primaryButtonText}>{submitLabel}</Text>
          )}
        </TouchableOpacity>
      </View>
    );
  }

  return (
    <View style={styles.stepContent}>
      <View style={styles.stepTitleRow}>
        <Text style={styles.stepTitle}>Report details</Text>
      </View>
      <Text style={styles.stepSubtitle}>
        Tell responders what is happening at this location.
      </Text>

      <Text style={styles.label}>Incident type</Text>
      <View style={styles.incidentTypeGrid}>
        {INCIDENT_TYPE_OPTIONS.map((option) => {
          const selected = incidentType === option.value;
          return (
            <TouchableOpacity
              key={option.value}
              style={[
                styles.incidentTypeOption,
                selected && styles.incidentTypeOptionSelected,
              ]}
              onPress={() => onChangeIncidentType(option.value)}
              disabled={submitting}
              accessibilityRole="button"
              accessibilityState={{ selected, disabled: submitting }}
              accessibilityLabel={`Incident type ${option.label}`}
            >
              <Ionicons
                name={option.icon}
                size={22}
                color={selected ? reportColors.white : reportColors.primary}
              />
              <Text
                style={[
                  styles.incidentTypeOptionText,
                  selected && styles.incidentTypeOptionTextSelected,
                ]}
                numberOfLines={2}
              >
                {option.label}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>

      {incidentType === 'other' ? (
        <>
          <Text style={styles.label}>Specify incident type</Text>
          <TextInput
            style={styles.input}
            value={incidentTypeOther}
            onChangeText={onChangeIncidentTypeOther}
            placeholder="e.g. fallen electrical post"
            placeholderTextColor={reportColors.textLight}
            maxLength={80}
            editable={!submitting}
          />
        </>
      ) : null}

      <View style={styles.gpsRow}>
        <Ionicons name="location-sharp" size={18} color={reportColors.primary} />
        <Text style={styles.gpsText} numberOfLines={1}>
          {address?.label ?? (locationConfirmed ? 'Location captured' : 'Confirm location next')}
        </Text>
      </View>

      {locationConfirmed ? (
        <Text style={styles.pinConfirmedText}>
          Location pin confirmed on map
        </Text>
      ) : null}

      <Text style={styles.label}>Barangay</Text>
      {barangaySelectionLocked && barangayLockMessage ? (
        <Text style={styles.barangayHelperText}>{barangayLockMessage}</Text>
      ) : null}
      {barangaysLoading ? (
        <View style={styles.barangayLoadingRow}>
          <ActivityIndicator color={reportColors.primary} />
          <Text style={styles.barangayHelperText}>Loading barangays…</Text>
        </View>
      ) : barangaysError ? (
        <View style={styles.barangayErrorBlock}>
          <Text style={styles.errorText}>{barangaysError}</Text>
          <TouchableOpacity
            style={styles.secondaryButton}
            onPress={onRetryBarangays}
            disabled={submitting}
            accessibilityRole="button"
            accessibilityLabel="Retry loading barangays"
          >
            <Text style={styles.secondaryButtonText}>Retry</Text>
          </TouchableOpacity>
        </View>
      ) : (
        <View style={styles.barangaySelectBox}>
          {barangays.map((barangay) => {
            const selected = selectedBarangayId === barangay.id;
            return (
              <TouchableOpacity
                key={barangay.id}
                style={[
                  styles.barangayOption,
                  selected && styles.barangayOptionSelected,
                ]}
                onPress={() => onSelectBarangay(barangay.id)}
                disabled={submitting || barangaySelectionLocked}
                activeOpacity={barangaySelectionLocked ? 1 : 0.8}
                accessibilityRole="button"
                accessibilityState={{
                  selected,
                  disabled: submitting || barangaySelectionLocked,
                }}
                accessibilityLabel={
                  barangaySelectionLocked
                    ? `${barangay.name}, assigned barangay`
                    : barangay.name
                }
              >
                <Text
                  style={[
                    styles.barangayOptionText,
                    selected && styles.barangayOptionTextSelected,
                  ]}
                >
                  {barangay.name}
                </Text>
              </TouchableOpacity>
            );
          })}
        </View>
      )}

      <Text style={styles.label}>
        Specific location <Text style={styles.labelOptional}>(optional)</Text>
      </Text>
      <TextInput
        style={styles.input}
        value={locationNote}
        onChangeText={onChangeLocationNote}
        placeholder="e.g. near the covered court, 2nd floor"
        placeholderTextColor={reportColors.textLight}
        maxLength={160}
        editable={!submitting}
      />

      <Text style={styles.label}>Title</Text>
      <TextInput
        style={styles.input}
        value={title}
        onChangeText={onChangeTitle}
        placeholder="What happened?"
        placeholderTextColor={reportColors.textLight}
        maxLength={120}
        editable={!submitting}
      />

      <Text style={styles.label}>Description</Text>
      <TextInput
        style={[styles.input, styles.textArea]}
        value={description}
        onChangeText={onChangeDescription}
        placeholder="Details of Report"
        placeholderTextColor={reportColors.textLight}
        maxLength={2000}
        multiline
        textAlignVertical="top"
        editable={!submitting}
      />

      <Text style={styles.privacyNotice}>
        Your registered contact number may be accessed only by authorized
        BDRRMO/MDRRMO personnel handling this incident, solely for verification
        and coordination. It is not public, not shown in feeds/maps/exports, and
        not available to the Mayor&apos;s read-only incident view.
      </Text>

      {error ? <StatusText style={[styles.errorText, { marginTop: 8 }]}>{error}</StatusText> : null}

      <View style={styles.footerRow}>
        <TouchableOpacity
          style={styles.secondaryButton}
          onPress={onBack}
          disabled={submitting}
          accessibilityRole="button"
          accessibilityLabel="Back"
        >
          <Text style={styles.secondaryButtonText}>Back</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.primaryButton, submitting && styles.primaryButtonDisabled]}
          onPress={onSubmit}
          disabled={submitting}
          accessibilityRole="button"
          accessibilityLabel={submitLabel}
        >
          {submitting ? (
            <ActivityIndicator color={reportColors.white} />
          ) : (
            <Text style={styles.primaryButtonText}>{submitLabel}</Text>
          )}
        </TouchableOpacity>
      </View>
    </View>
  );
}
