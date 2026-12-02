/**
 * Predefined Hebrew/English text pairs for admin fields that otherwise require
 * typing the same boilerplate per product (care instructions, sizing
 * recommendations). Selecting a preset fills both languages at once; the admin
 * can still edit either side freely, or pick "Custom" for free text.
 */

export interface TextPreset {
  id: string
  label_en: string
  label_he: string
  text_en: string
  text_he: string
}

export const CARE_INSTRUCTIONS_PRESETS: TextPreset[] = [
  {
    id: 'soft_nappa_leather',
    label_en: 'Soft Nappa Leather',
    label_he: 'עור נאפה רך',
    text_en:
      'Gently clean using a soft, clean and dry cloth. Avoid excessive water, alcohol or strong cleaning products. A leather conditioner suitable for soft leather may be used occasionally after testing it on a hidden area. Store in a cool, dry place away from direct sunlight.',
    text_he:
      'מומלץ לנקות בעדינות באמצעות מטלית רכה, נקייה ויבשה. אין להשתמש בכמות גדולה של מים, אלכוהול או חומרי ניקוי חזקים. ניתן להשתמש מדי פעם בחומר ייעודי להזנת עור. יש לאחסן במקום יבש ומוצל.',
  },
  {
    id: 'suede_leather',
    label_en: 'Suede Leather',
    label_he: 'זמש',
    text_en:
      'Gently clean using a dedicated suede brush, brushing in one consistent direction. Do not clean with water or a wet cloth. A suede protection spray is recommended before use, after testing it on a hidden area.',
    text_he:
      'יש לנקות בעדינות באמצעות מברשת ייעודית לזמש ובכיוון אחיד. אין להשתמש במים או במטלית רטובה. מומלץ להשתמש בספריי הגנה ייעודי לזמש לפני השימוש.',
  },
  {
    id: 'nubuck_leather',
    label_en: 'Nubuck Leather',
    label_he: 'עור נובוק',
    text_en:
      'Gently clean using a dedicated suede/nubuck brush, brushing in one consistent direction to lift dirt and restore the nap. Do not clean with water or a wet cloth. A nubuck protection spray is recommended before use, after testing it on a hidden area.',
    text_he:
      'יש לנקות בעדינות באמצעות מברשת ייעודית לזמש/נובוק ובכיוון אחיד, כדי להסיר לכלוך ולהחזיר את המרקם השעיר. אין להשתמש במים או במטלית רטובה. מומלץ להשתמש בספריי הגנה ייעודי לעור נובוק לפני השימוש.',
  },
  {
    id: 'patent_leather',
    label_en: 'Patent Leather',
    label_he: 'עור פטנט',
    text_en:
      'Clean using a soft, slightly damp cloth and dry immediately afterward. Do not use hard brushes, alcohol or strong cleaning products. Keep away from heat and prolonged sunlight, and avoid extended contact with materials or colors that may transfer onto the product.',
    text_he:
      'יש לנקות באמצעות מטלית רכה ולחה מעט, ולאחר מכן לייבש מיד. אין להשתמש במברשות קשות, אלכוהול או חומרי ניקוי חזקים. יש להרחיק מחום ומחשיפה ממושכת לשמש ולמנוע מגע ממושך עם חומרים או צבעים שעלולים לעבור למוצר.',
  },
  {
    id: 'rubber',
    label_en: 'Rubber',
    label_he: 'גומי',
    text_en:
      'Clean using a damp cloth with a small amount of mild soap. Remove any remaining soap and allow the product to air dry. Do not use bleach, alcohol or strong cleaning products, and do not dry using a direct heat source.',
    text_he:
      'ניתן לנקות באמצעות מטלית לחה עם מעט סבון עדין. לאחר הניקוי יש להסיר שאריות סבון ולייבש באוויר. אין להשתמש באקונומיקה, אלכוהול או חומרים חזקים, ואין לייבש באמצעות מקור חום ישיר.',
  },
  {
    id: 'cotton',
    label_en: 'Cotton',
    label_he: 'כותנה',
    text_en:
      'Hand wash or machine wash on a delicate cycle in cold water with a mild detergent, or dry clean. Do not use bleach. Reshape the item while still damp and dry it flat, away from direct sunlight. Iron on low heat if needed.',
    text_he:
      'ניתן לכבס בכיבוס יד או בתוכנית עדינה במים קרים עם חומר ניקוי עדין, או לנקות בניקוי יבש. אין להשתמש באקונומיקה. יש ליישר את הפריט בעודו לח ולייבש בשטוח, הרחק משמש ישירה. במידת הצורך ניתן לגהץ בחום נמוך.',
  },
  {
    id: 'silk',
    label_en: 'Silk',
    label_he: 'משי',
    text_en:
      'Dry cleaning is recommended. If washing by hand, use cold water and a detergent suitable for delicate fabrics, without rubbing or wringing. Do not use bleach or a tumble dryer. Dry flat in the shade and iron on the lowest heat setting, preferably through a cloth.',
    text_he:
      'מומלץ לנקות בניקוי יבש. בכיבוס יד יש להשתמש במים קרים ובחומר ניקוי המתאים לבדים עדינים, בלי לשפשף ובלי לסחוט. אין להשתמש באקונומיקה או במייבש כבישה. יש לייבש בשטוח ובצל ולגהץ בחום הנמוך ביותר, עדיף דרך מטלית.',
  },
  {
    id: 'synthetic_fabric',
    label_en: 'Synthetic Fabric',
    label_he: 'בד סינתטי',
    text_en:
      'Hand wash or machine wash on a delicate cycle at up to 30°C with a mild detergent. Do not use bleach or fabric softener. Do not tumble dry; dry in the shade, away from a direct heat source. Iron on low heat only if needed, preferably through a cloth.',
    text_he:
      'ניתן לכבס בכיבוס יד או בתוכנית עדינה עד 30 מעלות עם חומר ניקוי עדין. אין להשתמש באקונומיקה או במרכך. אין לייבש במייבש כבישה; יש לייבש בצל והרחק ממקור חום ישיר. יש לגהץ בחום נמוך בלבד ובמידת הצורך, עדיף דרך מטלית.',
  },
  {
    id: 'wool_cashmere',
    label_en: 'Wool / Cashmere',
    label_he: 'צמר / קשמיר',
    text_en:
      'Dry cleaning, or a gentle hand wash in cold water with a detergent suitable for wool, is recommended. Do not rub, wring or soak for a long time. Press out excess water in a towel, reshape the item and dry it flat in the shade. Store folded rather than hung, and remove pilling with a dedicated comb.',
    text_he:
      'מומלץ לנקות בניקוי יבש או בכיבוס יד עדין במים קרים עם חומר ניקוי המתאים לצמר. אין לשפשף, לסחוט או להשרות לאורך זמן. יש לספוג עודפי מים במגבת, ליישר את הפריט ולייבש בשטוח ובצל. מומלץ לאחסן מקופל ולא על קולב, ולהסיר כימומים באמצעות מסרק ייעודי.',
  },
  {
    id: 'metal_charms',
    label_en: 'Metal Charms & Hardware',
    label_he: 'תליונים ואביזרי מתכת',
    text_en:
      'Wipe gently with a soft, dry cloth after use. Avoid contact with water, perfume, creams and cleaning products, which may damage the plating. Remove the item before showering, swimming or sport, and store it separately in a dry place to prevent scratches.',
    text_he:
      'יש לנגב בעדינות במטלית רכה ויבשה לאחר השימוש. יש להימנע ממגע עם מים, בושם, קרמים וחומרי ניקוי, שעלולים לפגוע בציפוי. מומלץ להסיר את הפריט לפני מקלחת, שחייה או פעילות ספורטיבית ולאחסן בנפרד במקום יבש כדי למנוע שריטות.',
  },
]

export const SIZING_RECOMMENDATION_PRESETS: TextPreset[] = [
  {
    id: 'true_to_size',
    label_en: 'True to Size',
    label_he: 'מידה במידה',
    text_en: 'This style fits true to size. We recommend selecting your usual size.',
    text_he: 'הדגם תואם למידה. מומלץ לבחור במידה הרגילה שלך.',
  },
  {
    id: 'runs_small_size_up',
    label_en: 'Runs Small – Size Up',
    label_he: 'קטן במידה – להגדיל מידה',
    text_en: 'This style runs small. We recommend selecting one size larger than your usual size.',
    text_he: 'הדגם קטן יחסית. מומלץ לבחור מידה אחת מעל המידה הרגילה שלך.',
  },
  {
    id: 'runs_large_size_down',
    label_en: 'Runs Large – Size Down',
    label_he: 'גדול במידה – להקטין מידה',
    text_en: 'This style runs large. We recommend selecting one size smaller than your usual size.',
    text_he: 'הדגם גדול יחסית. מומלץ לבחור מידה אחת מתחת למידה הרגילה שלך.',
  },
  {
    id: 'narrow_foot',
    label_en: 'Suitable for a Narrow Foot',
    label_he: 'מתאים לכף רגל צרה',
    text_en:
      'This style is especially suitable for a narrow foot. Customers with a wider foot may consider selecting one size larger.',
    text_he: 'הדגם מתאים במיוחד לכף רגל צרה. לבעלות כף רגל רחבה מומלץ לשקול מידה אחת מעל.',
  },
  {
    id: 'wide_foot',
    label_en: 'Suitable for a Wide Foot',
    label_he: 'מתאים לכף רגל רחבה',
    text_en: 'This style is suitable for a wider foot. We recommend selecting your usual size.',
    text_he: 'הדגם מתאים גם לכף רגל רחבה. מומלץ לבחור במידה הרגילה שלך.',
  },
  {
    id: 'between_sizes_up',
    label_en: 'Between Sizes – Size Up',
    label_he: 'בין מידות – להגדיל',
    text_en: 'If you are between two sizes, we recommend selecting the larger size.',
    text_he: 'אם את מתלבטת בין שתי מידות, מומלץ לבחור במידה הגדולה יותר.',
  },
  {
    id: 'between_sizes_down',
    label_en: 'Between Sizes – Size Down',
    label_he: 'בין מידות – להקטין',
    text_en: 'If you are between two sizes, we recommend selecting the smaller size.',
    text_he: 'אם את מתלבטת בין שתי מידות, מומלץ לבחור במידה הקטנה יותר.',
  },
]
