import { Ionicons } from "@expo/vector-icons";
import React from "react";
import { Pressable, StyleSheet } from "react-native";

export type ScrollToTopButtonProps = {
  /** Кнопка видна, только когда список прокручен ниже порога. */
  visible: boolean;
  onPress: () => void;
};

/**
 * Компактная полупрозрачная кнопка «Наверх», позиционируемая родителем
 * абсолютно поверх плиток списка (right/top/z-index задаёт родительский
 * контейнер с position: "relative").
 */
export default function ScrollToTopButton({
  visible,
  onPress,
}: ScrollToTopButtonProps) {
  if (!visible) return null;
  return (
    <Pressable
      style={styles.btn}
      onPress={onPress}
      hitSlop={12}
      accessibilityLabel="В начало"
    >
      <Ionicons name="arrow-up" size={22} color="#f0f4f8" />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  btn: {
    position: "absolute",
    top: 10,
    right: 10,
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: "rgba(20, 24, 32, 0.88)",
    borderWidth: 1,
    borderColor: "#2f3a4d",
    alignItems: "center",
    justifyContent: "center",
    elevation: 6,
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.3,
    shadowRadius: 4,
    zIndex: 20,
  },
});
