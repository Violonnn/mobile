import React, { useRef, useState } from 'react';
import {
  View,
  Text,
  TextInput,
  Pressable,
  StyleSheet,
  type TextInputInstance,
} from 'react-native';
import { registerColors, registerStyles as styles } from '../../styles/screens/register.styles';
import { getOtpDimensions } from '../../lib/layout';

const OTP_LENGTH = 6;

type Props = {
  value: string;
  onChange: (v: string) => void;
  hasError?: boolean;
  availableWidth?: number;
};

export default function OTPInput({
  value,
  onChange,
  hasError = false,
  availableWidth,
}: Props) {
  const hiddenInputRef = useRef<TextInputInstance>(null);
  const [focused, setFocused] = useState(false);
  const { boxWidth, boxHeight, gap, fontSize } = getOtpDimensions(
    OTP_LENGTH,
    56,
    availableWidth,
  );

  const handlePress = () => {
    hiddenInputRef.current?.focus();
  };

  const digits = Array.from({ length: OTP_LENGTH }, (_, i) => value[i] || '');

  return (
    <View style={localStyles.container}>
      <Pressable onPress={handlePress} style={[styles.otpBoxRow, { gap }]}
        accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" aria-hidden tabIndex={-1}>
        {digits.map((digit, i) => {
          const isActive = value.length === i;
          return (
            <View
              key={i}
              style={[
                styles.otpBox,
                { width: boxWidth, height: boxHeight },
                !!digit && styles.otpBoxFilled,
                isActive && !hasError && styles.otpBoxActive,
                hasError && styles.otpBoxError,
              ]}
            >
              <Text style={[styles.otpBoxText, { fontSize }]}>{digit}</Text>
              {focused && i === Math.min(value.length, OTP_LENGTH - 1) ? (
                <View pointerEvents="none" style={localStyles.focusOutline} />
              ) : null}
            </View>
          );
        })}
      </Pressable>

      <TextInput
        ref={hiddenInputRef}
        value={value}
        accessibilityLabel="Six-digit verification code"
        aria-invalid={hasError}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onChangeText={(text) => {
          const numericText = text.replace(/\D/g, '').slice(0, OTP_LENGTH);
          onChange(numericText);
        }}
        keyboardType="number-pad"
        maxLength={OTP_LENGTH}
        style={localStyles.hiddenTextInput}
        caretHidden
        autoComplete="sms-otp"
        textContentType="oneTimeCode"
      />
    </View>
  );
}

const localStyles = StyleSheet.create({
  container: {
    justifyContent: 'center',
    alignItems: 'center',
    position: 'relative',
    width: '100%',
  },
  hiddenTextInput: {
    position: 'absolute',
    width: '100%',
    height: '100%',
    opacity: 0,
    zIndex: 1,
  },
  focusOutline: {
    ...StyleSheet.absoluteFill,
    borderRadius: 8,
    borderWidth: 2,
    borderColor: registerColors.primary,
    margin: 3,
  },
});
